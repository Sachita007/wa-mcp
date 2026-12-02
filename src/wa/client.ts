// CONTRACT STUB — implemented by the wa-core agent. Keep exported names/signatures stable.
import type { WASocket } from 'baileys'
import type { ConnectionStatus } from '../types.ts'

export interface StartOptions {
	/** If set and not yet registered, request a pairing code for this phone (digits, with country code) instead of QR. */
	pairingPhone?: string
}

export class WhatsAppClient {
	/** Start (or restart) the socket using the saved session in paths().auth. Resolves once the socket is created (not necessarily open). Auto-reconnects on transient disconnects. */
	async start(_opts: StartOptions = {}): Promise<void> {
		throw new Error('not implemented')
	}
	/** Close socket without logging out (session kept). */
	async stop(): Promise<void> {
		throw new Error('not implemented')
	}
	/** Log out from WhatsApp and delete the saved session. */
	async logout(): Promise<void> {
		throw new Error('not implemented')
	}
	/** Request a pairing code for phone (digits incl. country code). Socket must be started and not registered. */
	async requestPairingCode(_phone: string): Promise<string> {
		throw new Error('not implemented')
	}
	status(): ConnectionStatus {
		throw new Error('not implemented')
	}
	isConnected(): boolean {
		throw new Error('not implemented')
	}
	/** Connected socket. Throws UserError("WhatsApp is not connected ...") if not open. */
	get sock(): WASocket {
		throw new Error('not implemented')
	}
}

export const wa = new WhatsAppClient()
