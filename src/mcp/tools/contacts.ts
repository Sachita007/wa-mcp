import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { db } from '../../db/index.ts'
import {
	defaultCountryCode,
	deleteAlias,
	describeChat,
	describePerson,
	formatTime,
	listAliases,
	normalizePhone,
	resolve,
	setAlias,
	setLocalName
} from '../../resolve/index.ts'
import { type ContactRow, type EntityKind, type GroupRow, UserError } from '../../types.ts'
import { checkNumbers, getProfile, setBlocked } from '../../wa/actions.ts'
import { defineTool, resolvePerson, resolveTarget } from '../util.ts'

const norm = (s: string) =>
	s
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.trim()

export function registerContactTools(server: McpServer) {
	defineTool(
		server,
		'wa_resolve',
		{
			title: 'Resolve a name/number',
			description:
				'Check how a person/group string would be understood BEFORE acting on it. Accepts a phone number ("+91 98765 43210"), contact name, group name, or alias. Returns status "ok" (single match), "ambiguous" (candidates -- ask the user which), or "not_found". Use this when unsure who the user means.',
			input: {
				input: z.string().min(1),
				kind: z.enum(['person', 'group', 'any']).default('any'),
				for_send: z.boolean().default(false).describe('Use the stricter matching applied when sending (no fuzzy matches).')
			},
			hints: { readOnly: true }
		},
		({ input, kind, for_send }) => {
			const kinds: EntityKind[] | undefined = kind === 'any' ? undefined : [kind]
			const r = resolve(input, { kinds, forSend: for_send })
			const render = (m: { kind: string; name: string; number: string | null; jid: string; matched_by: string; score: number }) => ({
				type: m.kind,
				name: m.name,
				number: m.number,
				id: m.jid,
				matched_by: m.matched_by,
				score: m.score
			})
			if (r.status === 'ok') return { status: 'ok', match: render(r.match) }
			if (r.status === 'ambiguous') return { status: 'ambiguous', message: 'Multiple matches. Ask the user which one, or use the number.', candidates: r.candidates.map(render) }
			return { status: 'not_found', input: r.input, hint: r.hint }
		}
	)

	defineTool(
		server,
		'wa_find_contact',
		{
			title: 'Find contacts',
			description: 'Search known contacts by (partial) name or (partial) phone number. Returns name, number, id and last activity time, most recently active first.',
			input: { query: z.string().min(1), limit: z.number().int().min(1).max(100).default(20) },
			hints: { readOnly: true }
		},
		({ query, limit }) => {
			const q = norm(query)
			const digits = query.replace(/\D/g, '')
			const rows = db().query('SELECT * FROM contacts').all() as ContactRow[]
			const seen = new Map<string, { view: ReturnType<typeof describePerson>; activity: number }>()
			const chatAt = db().query('SELECT last_message_at FROM chats WHERE jid = ?')
			const activityOf = (...jids: (string | null)[]) =>
				Math.max(0, ...jids.filter((j): j is string => !!j).map((j) => (chatAt.get(j) as { last_message_at: number | null } | null)?.last_message_at ?? 0))
			for (const r of rows) {
				const names = [r.local_name, r.saved_name, r.verified_name, r.push_name].filter((n): n is string => !!n?.trim())
				const hit = names.some((n) => norm(n).includes(q)) || (digits.length >= 3 && !!r.phone && r.phone.includes(digits))
				if (!hit) continue
				const view = describePerson(r.jid)
				const key = view.number ?? view.id
				const act = activityOf(r.jid, r.lid, r.phone ? `${r.phone}@s.whatsapp.net` : null)
				const prev = seen.get(key)
				if (!prev || act > prev.activity) seen.set(key, { view, activity: act })
			}
			const out = [...seen.values()]
				.sort((a, b) => b.activity - a.activity || a.view.name.localeCompare(b.view.name))
				.slice(0, limit)
				.map((s) => ({ ...s.view, last_activity: s.activity ? formatTime(s.activity) : null }))
			return { count: out.length, contacts: out }
		}
	)

	defineTool(
		server,
		'wa_find_group',
		{
			title: 'Find groups',
			description: 'Search groups by (partial) name. Returns name, id, member count and last activity, most recently active first.',
			input: { query: z.string().min(1), limit: z.number().int().min(1).max(100).default(20) },
			hints: { readOnly: true }
		},
		({ query, limit }) => {
			const q = norm(query)
			const rows = db()
				.query('SELECT g.*, c.last_message_at AS last_at FROM groups g LEFT JOIN chats c ON c.jid = g.jid ORDER BY COALESCE(c.last_message_at, 0) DESC')
				.all() as (GroupRow & { last_at: number | null })[]
			const out = rows
				.filter((g) => norm(g.subject ?? '').includes(q))
				.slice(0, limit)
				.map((g) => ({ name: g.subject, id: g.jid, size: g.size, last_activity: g.last_at ? formatTime(g.last_at) : null }))
			return { count: out.length, groups: out }
		}
	)

	defineTool(
		server,
		'wa_check_number',
		{
			title: 'Check numbers on WhatsApp',
			description: 'Check whether phone numbers are registered on WhatsApp. Numbers may be formatted freely ("+91 98765 43210"); numbers without a country code use the default country code.',
			input: { numbers: z.array(z.string()).min(1).max(50) },
			hints: { readOnly: true, openWorld: true }
		},
		async ({ numbers }) => {
			const cc = defaultCountryCode()
			const parsed = numbers.map((n) => ({ input: n, phone: normalizePhone(n, cc) }))
			const valid = parsed.filter((p) => p.phone).map((p) => p.phone!)
			const res = valid.length ? await checkNumbers(valid) : []
			return {
				results: parsed.map((p) => {
					if (!p.phone) return { input: p.input, valid: false, on_whatsapp: false, note: 'Not a valid phone number (include the country code).' }
					const r = res.find((x) => x.phone === p.phone)
					return { input: p.input, number: `+${p.phone}`, on_whatsapp: !!r?.exists, ...(r?.exists && r.jid ? { name: describePerson(r.jid).name } : {}) }
				})
			}
		}
	)

	defineTool(
		server,
		'wa_get_profile',
		{
			title: 'Get profile',
			description: 'Profile info for a person or group: About/status text, profile picture URL, and business details if it is a business account.',
			input: { target: z.string().describe('Person (name/number/alias) or group name.') },
			hints: { readOnly: true, openWorld: true }
		},
		async ({ target }) => {
			const ent = resolveTarget(target, ['person', 'group'])
			const p = await getProfile(ent.jid)
			const who = ent.kind === 'group' ? describeChat(ent.jid) : describePerson(ent.jid)
			return { ...who, status: p.status, picture_url: p.picture_url, business: p.business }
		}
	)

	defineTool(
		server,
		'wa_block',
		{
			title: 'Block / unblock',
			description: 'Block (block: true) or unblock (block: false) a person on WhatsApp.',
			input: { person: z.string(), block: z.boolean() },
			hints: { openWorld: true, idempotent: true, destructive: true }
		},
		async ({ person, block }) => {
			const p = resolvePerson(person, true)
			await setBlocked(p.jid, block)
			return { ...describePerson(p.jid), blocked: block }
		}
	)

	defineTool(
		server,
		'wa_alias_set',
		{
			title: 'Set alias',
			description: 'Create (or repoint) a short alias for a person or group, e.g. alias "mom" or "team". Aliases can then be used anywhere a name/number is accepted.',
			input: { alias: z.string().min(1), target: z.string().describe('Person (name/number) or group the alias should point to.') },
			hints: { idempotent: true }
		},
		({ alias, target }) => {
			const ent = resolveTarget(target, ['person', 'group'], true)
			setAlias(alias, ent.jid)
			return { alias, target: ent.kind === 'group' ? describeChat(ent.jid) : describePerson(ent.jid) }
		}
	)

	defineTool(server, 'wa_alias_list', { title: 'List aliases', description: 'List all aliases and what they point to.', input: {}, hints: { readOnly: true } }, () => ({ aliases: listAliases() }))

	defineTool(
		server,
		'wa_alias_delete',
		{
			title: 'Delete alias',
			description: 'Delete an alias (the person/group itself is untouched).',
			input: { alias: z.string().min(1) },
			hints: { idempotent: true, destructive: true }
		},
		({ alias }) => {
			if (!deleteAlias(alias)) throw new UserError(`No alias named "${alias}". Use wa_alias_list.`)
			return { deleted: alias }
		}
	)

	defineTool(
		server,
		'wa_contact_rename',
		{
			title: 'Rename contact locally',
			description: 'Set a local display name for a person (only inside wa-mcp, does not change your phone contacts). Pass name: null to clear it.',
			input: { person: z.string(), name: z.string().nullable() },
			hints: { idempotent: true }
		},
		({ person, name }) => {
			const p = resolvePerson(person)
			setLocalName(p.jid, name)
			return describePerson(p.jid)
		}
	)

}
