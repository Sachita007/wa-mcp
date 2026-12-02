import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import makeWASocket, {
	Browsers,
	DisconnectReason,
	WAMessageStubType,
	fetchLatestBaileysVersion,
	jidNormalizedUser,
	makeCacheableSignalKeyStore,
	useMultiFileAuthState,
	type BaileysEventMap,
	type WAMessage,
	type WASocket
} from 'baileys'
import { ensureDirs, paths } from '../config.ts'
import { bus } from '../events.ts'
import { baileysLogger, childLogger } from '../logger.ts'
import { setInternal } from '../settings.ts'
import { UserError, type ConnectionState, type ConnectionStatus } from '../types.ts'
import { canonicalChatJid, lookupPnForLid, phoneFromJid, type MeInfo } from './normalize.ts'
import {
	applyEdit,
	applyParticipantsUpdate,
	applyRevoke,
	getRawMessage,
	patchGroup,
	recordLidMapping,
	storeMessages,
	storeReaction,
	upsertChats,
	upsertContacts,
	upsertGroupMetadata
} from './store.ts'

const log = childLogger('wa-client')

export interface StartOptions {
	/** If set and not yet registered, request a pairing code for this phone (digits, with country code) instead of QR. */
	pairingPhone?: string
}

const NOT_CONNECTED = 'WhatsApp is not connected. Run wa_connect / open the setup page and scan the QR.'
const MAX_BACKOFF_MS = 60_000

/**
 * Browser identity shown in "Linked devices". A *Desktop* identity makes the phone send full chat history.
 * NOTE: WhatsApp currently rejects Browsers.macOS('Desktop') with 428 before the QR stage, so we use Windows Desktop
 * and fall back to Baileys' default identity if the preferred one is ever rejected the same way.
 */
const PREFERRED_BROWSER = Browsers.windows('Desktop')

function statusCodeOf(err: unknown): number | undefined {
	return (err as { output?: { statusCode?: number } } | undefined)?.output?.statusCode
}

function reasonName(code: number | undefined, err: unknown): string {
	const name = code !== undefined ? DisconnectReason[code] : undefined
	const msg = err instanceof Error ? err.message : ''
	return [name ?? (code !== undefined ? String(code) : null), msg].filter(Boolean).join(': ') || 'unknown'
}

export class WhatsAppClient {
	private _sock: WASocket | null = null
	private gen = 0
	private stopped = true
	private starting: Promise<void> | null = null
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null
	private backoff = 1000
	private pairingPhone: string | null = null
	private qrSeen = false
	private qrWaiters: (() => void)[] = []
	private pairingInFlight: Promise<string> | null = null
	private useDefaultBrowser = false
	private registeredAtConnect = false
	private st: ConnectionStatus = {
		state: 'idle',
		qr: null,
		pairing_code: null,
		me: null,
		connected_since: null,
		last_disconnect_reason: null,
		history_sync: { in_progress: false, messages_synced: 0 }
	}

	/** Start (or restart) the socket using the saved session in paths().auth. Resolves once the socket is created (not necessarily open). Auto-reconnects on transient disconnects. */
	async start(opts: StartOptions = {}): Promise<void> {
		this.stopped = false
		if (opts.pairingPhone) this.pairingPhone = opts.pairingPhone.replace(/\D/g, '')
		this.clearTimer()
		if (this.starting) return this.starting
		this.starting = this.connect().finally(() => {
			this.starting = null
		})
		return this.starting
	}

	/** Close socket without logging out (session kept). */
	async stop(): Promise<void> {
		this.stopped = true
		this.clearTimer()
		this.teardownSocket()
		this.set({ state: 'closed', qr: null, pairing_code: null })
	}

	/** Log out from WhatsApp and delete the saved session. */
	async logout(): Promise<void> {
		this.stopped = true
		this.clearTimer()
		const sock = this._sock
		if (sock && this.st.state === 'open') {
			try {
				await sock.logout()
			} catch (err) {
				log.warn({ err }, 'logout request failed; clearing local session anyway')
			}
		}
		this.teardownSocket()
		this.clearAuth()
		this.set({ state: 'logged_out', qr: null, pairing_code: null, me: null, connected_since: null })
	}

	/** Request a pairing code for phone (digits incl. country code). Socket must be started and not registered. */
	async requestPairingCode(phone: string): Promise<string> {
		const digits = phone.replace(/\D/g, '')
		if (digits.length < 6) throw new UserError('Invalid phone number. Use digits with the country code, e.g. 919876543210.')
		if (!this._sock) await this.start()
		const sock = this._sock
		if (!sock) throw new UserError(NOT_CONNECTED)
		if (sock.authState.creds.registered) throw new UserError('This device is already linked to a WhatsApp account. Log out first to link a different one.')
		if (this.pairingInFlight) return this.pairingInFlight
		this.pairingInFlight = (async () => {
			await this.waitForQr(20_000)
			if (this._sock !== sock) throw new UserError('Connection was reset while requesting the pairing code. Try again.')
			const code = await sock.requestPairingCode(digits)
			this.set({ state: 'pairing', qr: null, pairing_code: code })
			return code
		})().finally(() => {
			this.pairingInFlight = null
		})
		return this.pairingInFlight
	}

	status(): ConnectionStatus {
		return { ...this.st, me: this.st.me ? { ...this.st.me } : null, history_sync: { ...this.st.history_sync } }
	}

	isConnected(): boolean {
		return this._sock !== null && this.st.state === 'open'
	}

	/** Connected socket. Throws UserError("WhatsApp is not connected ...") if not open. */
	get sock(): WASocket {
		if (!this._sock || this.st.state !== 'open') throw new UserError(NOT_CONNECTED)
		return this._sock
	}

	// ---------- internals ----------

	private set(patch: Partial<ConnectionStatus>) {
		this.st = { ...this.st, ...patch }
		bus.emit('connection.update', this.status())
	}

	private clearTimer() {
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
		this.reconnectTimer = null
	}

	private teardownSocket() {
		this.gen++ // invalidates handlers of the old socket
		const s = this._sock
		this._sock = null
		this.qrSeen = false
		this.flushQrWaiters()
		if (s) {
			try {
				s.end(undefined)
			} catch (err) {
				log.debug({ err }, 'socket end failed')
			}
		}
	}

	private clearAuth() {
		const dir = paths().auth
		try {
			for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true })
		} catch (err) {
			log.warn({ err }, 'failed to clear auth folder')
		}
	}

	private flushQrWaiters() {
		const w = this.qrWaiters
		this.qrWaiters = []
		for (const f of w) f()
	}

	private waitForQr(timeoutMs: number): Promise<void> {
		if (this.qrSeen) return Promise.resolve()
		return new Promise(resolve => {
			const t = setTimeout(resolve, timeoutMs)
			this.qrWaiters.push(() => {
				clearTimeout(t)
				resolve()
			})
		})
	}

	private scheduleReconnect(immediate = false) {
		if (this.stopped) return
		this.clearTimer()
		const delay = immediate ? 0 : this.backoff
		if (!immediate) this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS)
		log.info({ delay }, 'reconnecting')
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null
			this.starting = this.connect()
				.catch(err => {
					log.error({ err }, 'reconnect failed')
					this.set({ state: 'closed', last_disconnect_reason: err instanceof Error ? err.message : String(err) })
					this.scheduleReconnect()
				})
				.finally(() => {
					this.starting = null
				})
		}, delay)
	}

	private async connect(): Promise<void> {
		this.teardownSocket()
		const gen = this.gen
		const dirs = ensureDirs()
		this.set({ state: 'connecting', qr: null, pairing_code: null })
		const { state, saveCreds } = await useMultiFileAuthState(dirs.auth)
		let version: [number, number, number] | undefined
		try {
			const r = await Promise.race([fetchLatestBaileysVersion(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))])
			version = r.version
		} catch (err) {
			log.warn({ err }, 'could not fetch latest WhatsApp Web version; using Baileys default')
		}
		if (gen !== this.gen) return // stopped/restarted while awaiting

		const sock = makeWASocket({
			...(version ? { version } : {}),
			auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) },
			logger: baileysLogger,
			...(this.useDefaultBrowser ? {} : { browser: PREFERRED_BROWSER }),
			syncFullHistory: true,
			markOnlineOnConnect: false,
			getMessage: async key => {
				if (!key.remoteJid || !key.id) return undefined
				return getRawMessage(key.remoteJid, key.id)?.message ?? undefined
			}
		})
		this.registeredAtConnect = !!state.creds.registered
		this._sock = sock
		this.wire(sock, gen, saveCreds)

		if (this.pairingPhone && !state.creds.registered) {
			const phone = this.pairingPhone
			this.requestPairingCode(phone).catch(err => log.warn({ err }, 'automatic pairing code request failed'))
		}
	}

	private wire(sock: WASocket, gen: number, saveCreds: () => Promise<void>) {
		const alive = () => gen === this.gen
		sock.ev.process(async events => {
			if (!alive()) return
			const guard = async (name: string, fn: () => void | Promise<void>) => {
				try {
					await fn()
				} catch (err) {
					log.error({ err, event: name }, 'event handler failed')
				}
			}
			if (events['creds.update']) await guard('creds.update', () => saveCreds())
			if (events['connection.update']) await guard('connection.update', () => this.onConnection(sock, events['connection.update']!))
			if (events['lid-mapping.update']) await guard('lid-mapping.update', () => recordLidMapping(events['lid-mapping.update']!.lid, events['lid-mapping.update']!.pn))
			if (events['messaging-history.set']) await guard('messaging-history.set', () => this.onHistory(events['messaging-history.set']!))
			if (events['messaging-history.status']) {
				await guard('messaging-history.status', () => {
					if (events['messaging-history.status']!.status === 'complete') this.set({ history_sync: { ...this.st.history_sync, in_progress: false } })
				})
			}
			if (events['contacts.upsert']) await guard('contacts.upsert', () => upsertContacts(events['contacts.upsert']!))
			if (events['contacts.update']) await guard('contacts.update', () => upsertContacts(events['contacts.update']!))
			if (events['chats.upsert']) await guard('chats.upsert', () => upsertChats(events['chats.upsert']!))
			if (events['chats.update']) await guard('chats.update', () => upsertChats(events['chats.update']!))
			if (events['messages.upsert']) await guard('messages.upsert', () => this.onUpsert(events['messages.upsert']!))
			if (events['messages.update']) await guard('messages.update', () => this.onMessageUpdates(events['messages.update']!))
			if (events['messages.reaction']) {
				await guard('messages.reaction', () => {
					for (const r of events['messages.reaction']!) storeReaction(r.key, r.reaction, { source: 'live' })
				})
			}
			if (events['groups.upsert']) {
				await guard('groups.upsert', () => {
					for (const g of events['groups.upsert']!) {
						upsertGroupMetadata(g)
						bus.emit('group.updated', { group_jid: g.id, changes: { subject: g.subject, size: g.participants?.length ?? null, created: true } })
					}
				})
			}
			if (events['groups.update']) {
				await guard('groups.update', () => {
					for (const g of events['groups.update']!) {
						if (!g.id) continue
						const changes = patchGroup(g.id, g)
						if (Object.keys(changes).length) bus.emit('group.updated', { group_jid: g.id, changes })
					}
				})
			}
			if (events['group-participants.update']) {
				await guard('group-participants.update', () => {
					const u = events['group-participants.update']!
					const jids = applyParticipantsUpdate(u.id, u.action, u.participants)
					const by = u.authorPn ?? (u.author ? (isLidAuthor(u.author) ? (lookupPnForLid(jidNormalizedUser(u.author)) ?? u.author) : u.author) : null)
					bus.emit('group.participants', { group_jid: u.id, action: u.action, participants: jids, by })
				})
			}
		})
	}

	private async onConnection(sock: WASocket, u: BaileysEventMap['connection.update']) {
		if (u.qr) {
			this.qrSeen = true
			this.flushQrWaiters()
			// While a pairing code is active keep showing it instead of flipping back to QR.
			if (this.st.state !== 'pairing' && this.st.state !== 'open') this.set({ state: 'qr', qr: u.qr })
		}
		if (u.connection === 'connecting' && this.st.state === 'idle') this.set({ state: 'connecting' })
		if (u.connection === 'open') await this.onOpen(sock)
		if (u.connection === 'close') this.onClose(u.lastDisconnect?.error)
	}

	private async onOpen(sock: WASocket) {
		const user = sock.user ?? sock.authState.creds.me
		const jid = jidNormalizedUser(user?.id)
		const lidRaw = (user as { lid?: string } | undefined)?.lid ?? sock.authState.creds.me?.lid
		const me: MeInfo = {
			jid,
			lid: lidRaw ? jidNormalizedUser(lidRaw) : null,
			phone: phoneFromJid(jid),
			name: user?.name ?? null
		}
		this.backoff = 1000
		this.pairingPhone = null
		setInternal('me', me)
		if (me.lid) recordLidMapping(me.lid, me.jid)
		this.set({ state: 'open', qr: null, pairing_code: null, me, connected_since: Date.now(), last_disconnect_reason: null })
		log.info({ phone: me.phone }, 'WhatsApp connection open')
		// Make group names resolvable
		sock
			.groupFetchAllParticipating()
			.then(groups => {
				for (const g of Object.values(groups)) {
					try {
						upsertGroupMetadata(g)
					} catch (err) {
						log.warn({ err, group: g.id }, 'group metadata upsert failed')
					}
				}
				log.info({ groups: Object.keys(groups).length }, 'groups synced')
			})
			.catch(err => log.warn({ err }, 'groupFetchAllParticipating failed'))
	}

	private onClose(error: unknown) {
		const code = statusCodeOf(error)
		const reason = reasonName(code, error)
		const sawQr = this.qrSeen // teardownSocket() resets it
		log.info({ code, reason }, 'connection closed')
		this.pairingInFlight = null
		if (code === DisconnectReason.loggedOut) {
			this.stopped = true
			this.clearTimer()
			this.teardownSocket()
			this.clearAuth()
			this.set({ state: 'logged_out', qr: null, pairing_code: null, me: null, connected_since: null, last_disconnect_reason: reason })
			return
		}
		this.teardownSocket()
		if (this.stopped) {
			this.set({ state: 'closed', qr: null, pairing_code: null, last_disconnect_reason: reason })
			return
		}
		if (code === DisconnectReason.connectionClosed && !sawQr && !this.registeredAtConnect && !this.useDefaultBrowser) {
			// Rejected before even showing a QR: the browser identity is not accepted. Retry with Baileys' default.
			log.warn('WhatsApp rejected the Desktop browser identity; retrying with the default identity')
			this.useDefaultBrowser = true
			this.set({ state: 'connecting', qr: null, pairing_code: null, last_disconnect_reason: reason })
			this.scheduleReconnect(true)
			return
		}
		if (code === DisconnectReason.restartRequired) {
			// expected right after pairing / on server request: reconnect immediately
			this.set({ state: 'connecting', qr: null, pairing_code: null, last_disconnect_reason: reason })
			this.scheduleReconnect(true)
			return
		}
		if (code === DisconnectReason.connectionReplaced) {
			// Another client took this session over; reconnecting would just fight it.
			this.stopped = true
			this.set({ state: 'closed', qr: null, pairing_code: null, connected_since: null, last_disconnect_reason: 'connectionReplaced: session opened elsewhere' })
			return
		}
		this.set({ state: 'closed', qr: null, pairing_code: null, connected_since: null, last_disconnect_reason: reason })
		this.scheduleReconnect()
	}

	private onHistory(h: BaileysEventMap['messaging-history.set']) {
		for (const m of h.lidPnMappings ?? []) recordLidMapping(m.lid, m.pn)
		upsertContacts(h.contacts)
		upsertChats(h.chats)
		const stored = storeMessages(h.messages, { source: 'history' })
		const inProgress = h.isLatest === false || (h.progress != null && h.progress < 100)
		this.set({ history_sync: { in_progress: inProgress, messages_synced: this.st.history_sync.messages_synced + stored.length } })
		bus.emit('history.sync', { messages: stored.length, chats: h.chats.length, contacts: h.contacts.length, is_latest: h.isLatest ?? false })
	}

	private onUpsert(u: BaileysEventMap['messages.upsert']) {
		if (u.type === 'notify') {
			storeMessages(u.messages, { source: 'live' })
			return
		}
		// 'append': history-ish, except our own freshly sent messages (so message.received fires for them)
		const now = Math.floor(Date.now() / 1000)
		const fresh: WAMessage[] = []
		const old: WAMessage[] = []
		for (const m of u.messages) {
			const ts = Number(m.messageTimestamp ?? 0)
			;(m.key.fromMe && now - ts < 120 ? fresh : old).push(m)
		}
		if (old.length) storeMessages(old, { source: 'history' })
		if (fresh.length) storeMessages(fresh, { source: 'sent' })
	}

	private onMessageUpdates(updates: BaileysEventMap['messages.update']) {
		for (const { key, update } of updates) {
			const chat = canonicalChatJid(key.remoteJid, key.remoteJidAlt)
			if (!chat || !key.id) continue
			const u = update as Partial<WAMessage>
			if (u.messageStubType === WAMessageStubType.REVOKE || (u.message === null && 'message' in u)) {
				applyRevoke(chat, key.id, { source: 'live' })
				continue
			}
			const edited = u.message?.editedMessage?.message
			if (edited) applyEdit(chat, key.id, edited, { source: 'live' })
		}
	}
}

function isLidAuthor(jid: string): boolean {
	return jid.endsWith('@lid')
}

export const wa = new WhatsAppClient()

export type { ConnectionState }
