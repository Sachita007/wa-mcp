import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { db } from '../../db/index.ts'
import { describePerson, formatTime } from '../../resolve/index.ts'
import { getInternal } from '../../settings.ts'
import { type GroupParticipantRow, type GroupRow, UserError } from '../../types.ts'
import * as act from '../../wa/actions.ts'
import { defineTool, jidVariants, resolveGroup, resolvePerson } from '../util.ts'

const GROUP = 'Group name (exact or unique match) or alias.'

function myJids(): Set<string> {
	const me = getInternal<{ jid?: string; lid?: string | null } | null>('me', null)
	const s = new Set<string>()
	for (const j of [me?.jid, me?.lid]) if (j) for (const v of jidVariants(j)) s.add(v)
	return s
}

function participants(groupJid: string) {
	return db().query('SELECT * FROM group_participants WHERE group_jid = ?').all(groupJid) as GroupParticipantRow[]
}

function groupView(g: GroupRow, opts: { withParticipants?: boolean } = {}) {
	const ps = participants(g.jid)
	const mine = myJids()
	const me = ps.find((p) => mine.has(p.participant_jid))
	const last = db().query('SELECT last_message_at FROM chats WHERE jid = ?').get(g.jid) as { last_message_at: number | null } | null
	return {
		name: g.subject ?? 'Unknown group',
		id: g.jid,
		description: g.description,
		size: g.size ?? ps.length,
		announce_only_admins_can_send: !!g.announce,
		only_admins_can_edit_info: !!g.restrict,
		created: g.created_at_wa ? formatTime(g.created_at_wa) : null,
		owner: g.owner_jid ? describePerson(g.owner_jid) : null,
		i_am_admin: me ? !!me.admin : null,
		last_activity: last?.last_message_at ? formatTime(last.last_message_at) : null,
		...(opts.withParticipants
			? {
					participants: ps
						.map((p) => ({ ...describePerson(p.participant_jid), admin: p.admin ?? false }))
						.sort((a, b) => Number(!!b.admin) - Number(!!a.admin) || a.name.localeCompare(b.name))
				}
			: {})
	}
}

function loadGroup(jid: string): GroupRow {
	const g = db().query('SELECT * FROM groups WHERE jid = ?').get(jid) as GroupRow | null
	if (!g) throw new UserError('Group details are not stored yet. Call wa_get_group with refresh: true (needs a connection).')
	return g
}

export function registerGroupTools(server: McpServer) {
	defineTool(
		server,
		'wa_list_groups',
		{
			title: 'List groups',
			description: 'List groups you are in (from local data), most recently active first. `query` filters by name. Returns name, id, member count, whether you are admin, and last activity.',
			input: { query: z.string().optional(), limit: z.number().int().min(1).max(500).default(50) },
			hints: { readOnly: true }
		},
		({ query, limit }) => {
			const q = query?.trim().toLowerCase()
			const rows = db()
				.query('SELECT g.* FROM groups g LEFT JOIN chats c ON c.jid = g.jid ORDER BY COALESCE(c.last_message_at, 0) DESC')
				.all() as GroupRow[]
			const out = rows.filter((g) => !q || (g.subject ?? '').toLowerCase().includes(q)).slice(0, limit).map((g) => groupView(g))
			return { count: out.length, groups: out }
		}
	)

	defineTool(
		server,
		'wa_get_group',
		{
			title: 'Get group details',
			description: 'Group metadata and participants (name, number, admin flag). Set refresh: true to fetch the latest from WhatsApp first (requires connection).',
			input: { group: z.string().describe(GROUP), refresh: z.boolean().default(false) },
			hints: { readOnly: true, openWorld: true }
		},
		async ({ group, refresh }) => {
			const ent = resolveGroup(group)
			const g = refresh ? await act.refreshGroup(ent.jid) : loadGroup(ent.jid)
			return groupView(g, { withParticipants: true })
		}
	)

	defineTool(
		server,
		'wa_group_create',
		{
			title: 'Create group',
			description: 'Create a new WhatsApp group with a subject and initial participants (names or phone numbers; you are added automatically).',
			input: { subject: z.string().min(1).max(100), participants: z.array(z.string()).min(1).max(256) },
			hints: { openWorld: true }
		},
		async ({ subject, participants: ps }) => {
			const jids = ps.map((p) => resolvePerson(p, true).jid)
			const g = await act.groupCreate(subject, jids)
			return groupView(g, { withParticipants: true })
		}
	)

	defineTool(
		server,
		'wa_group_participants',
		{
			title: 'Manage group members',
			description: 'Add, remove, promote (make admin) or demote participants of a group. Requires you to be an admin. `people` are names or phone numbers. Returns per-person status.',
			input: {
				group: z.string().describe(GROUP),
				action: z.enum(['add', 'remove', 'promote', 'demote']),
				people: z.array(z.string()).min(1).max(100)
			},
			hints: { openWorld: true, destructive: true }
		},
		async ({ group, action, people }) => {
			const g = resolveGroup(group, true)
			const jids = people.map((p) => resolvePerson(p, true).jid)
			const res = await act.groupParticipants(g.jid, jids, action)
			return {
				group: g.name,
				action,
				results: res.map((r) => ({ ...describePerson(r.jid || null), status: r.status === '200' ? 'ok' : r.status }))
			}
		}
	)

	defineTool(
		server,
		'wa_group_update',
		{
			title: 'Update group settings',
			description: 'Change a group\'s subject (name), description, `announce` (true = only admins can send messages) or `restrict` (true = only admins can edit group info). Requires admin. Provide at least one field.',
			input: {
				group: z.string().describe(GROUP),
				subject: z.string().min(1).max(100).optional(),
				description: z.string().max(2048).optional(),
				announce: z.boolean().optional(),
				restrict: z.boolean().optional()
			},
			hints: { openWorld: true, idempotent: true }
		},
		async ({ group, subject, description, announce, restrict }) => {
			if (subject === undefined && description === undefined && announce === undefined && restrict === undefined) throw new UserError('Nothing to change: pass subject, description, announce or restrict.')
			const ent = resolveGroup(group, true)
			const g = await act.groupUpdate(ent.jid, { subject, description, announce, restrict })
			return groupView(g)
		}
	)

	defineTool(
		server,
		'wa_group_invite_link',
		{
			title: 'Group invite link',
			description: 'Get the invite link of a group (requires admin). revoke: true invalidates the old link and returns a new one.',
			input: { group: z.string().describe(GROUP), revoke: z.boolean().default(false) },
			hints: { openWorld: true }
		},
		async ({ group, revoke }) => {
			const g = resolveGroup(group, true)
			return { group: g.name, link: await act.groupInviteLink(g.jid, revoke), revoked_previous: revoke }
		}
	)

	defineTool(
		server,
		'wa_group_leave',
		{
			title: 'Leave group',
			description: 'DESTRUCTIVE: leave a group. Requires confirm: true.',
			input: { group: z.string().describe(GROUP), confirm: z.boolean() },
			hints: { openWorld: true, destructive: true }
		},
		async ({ group, confirm }) => {
			const g = resolveGroup(group, true)
			if (confirm !== true) throw new UserError(`Leaving "${g.name}" cannot be undone. Ask the user, then call again with confirm: true.`)
			await act.groupLeave(g.jid)
			return { left: g.name }
		}
	)
}
