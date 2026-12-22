import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import pg from 'pg'

const TEST_DB_URL = process.env.TEST_DATABASE_URL
const describePg = TEST_DB_URL ? describe : describe.skip

const SECRET_MEET_URL = 'https://meet.google.com/abc-defg-hij'

vi.mock('../src/services/meetService.js', () => ({
  createMeetLink: vi.fn(async () => SECRET_MEET_URL)
}))

describePg('Meetings real-Postgres integration', () => {
  let pool: pg.Pool

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-meetings-123456'
    const { initDb } = await import('../src/db.js')
    await initDb()
    pool = new pg.Pool({ connectionString: TEST_DB_URL })
  })

  afterAll(async () => {
    if (pool) await pool.end()
  })

  async function setupUsersFixture() {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const saRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status, scope_mode)
       VALUES ($1, $2, 'hash', 'super_admin', true, 'active', 'all') RETURNING id`,
      [`mtg-sa-${suffix}@example.com`, `Super ${suffix}`]
    )
    const adminARes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status, scope_mode)
       VALUES ($1, $2, 'hash', 'admin', true, 'active', 'assigned') RETURNING id`,
      [`mtg-adma-${suffix}@example.com`, `AdminA ${suffix}`]
    )
    const teamUserRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, admin_id, is_active, status)
       VALUES ($1, $2, 'hash', 'user', $3, true, 'active') RETURNING id`,
      [`mtg-u1-${suffix}@example.com`, `TeamUser ${suffix}`, adminARes.rows[0].id]
    )
    const otherUserRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status)
       VALUES ($1, $2, 'hash', 'user', true, 'active') RETURNING id`,
      [`mtg-u2-${suffix}@example.com`, `OtherUser ${suffix}`]
    )
    const inactiveRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status)
       VALUES ($1, $2, 'hash', 'user', false, 'blocked') RETURNING id`,
      [`mtg-u3-${suffix}@example.com`, `Inactive ${suffix}`]
    )

    const allUserIds = [
      saRes.rows[0].id,
      adminARes.rows[0].id,
      teamUserRes.rows[0].id,
      otherUserRes.rows[0].id,
      inactiveRes.rows[0].id
    ]

    return {
      saId: saRes.rows[0].id,
      adminAId: adminARes.rows[0].id,
      teamUserId: teamUserRes.rows[0].id,
      otherUserId: otherUserRes.rows[0].id,
      inactiveId: inactiveRes.rows[0].id,
      cleanup: async () => {
        await pool.query(`DELETE FROM meetings WHERE created_by = ANY($1::uuid[])`, [allUserIds])
        await pool.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[])`, [allUserIds])
        await pool.query(`DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[])`, [allUserIds])
        await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [allUserIds])
      }
    }
  }

  it('enforces link secrecy, DB-clock join gate (before/live/ended/cancelled), and non-audience 404', async () => {
    const fx = await setupUsersFixture()
    try {
      const {
        cancelMeeting,
        createMeeting,
        getManagedMeetingById,
        getMeetingById,
        joinMeeting,
        listMeetings
      } = await import('../src/services/meetingService.js')
      const { listNotifications } = await import('../src/services/notificationService.js')

      const startAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
      const endAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

      const created = await createMeeting({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'Team Secret Sync',
        description: 'Weekly review',
        start_at: startAt,
        end_at: endAt,
        audience_type: 'my_team'
      })

      // Organizer manageGet includes meet_url
      const managed = await getManagedMeetingById({
        actorId: fx.adminAId,
        actorRole: 'admin',
        meetingId: created.meeting.id
      })
      expect(managed.meeting.meet_url).toBe(SECRET_MEET_URL)

      // List & detail NEVER contain meet_url
      const teamList = await listMeetings({
        viewerId: fx.teamUserId,
        viewerRole: 'user',
        tab: 'upcoming',
        page: 1,
        pageSize: 20
      })
      expect(teamList.items.some((m) => m.id === created.meeting.id)).toBe(true)
      expect(JSON.stringify(teamList)).not.toContain(SECRET_MEET_URL)

      const detail = await getMeetingById({
        viewerId: fx.teamUserId,
        viewerRole: 'user',
        meetingId: created.meeting.id
      })
      expect(detail.meeting.can_join).toBe(false)
      expect('meet_url' in detail.meeting).toBe(false)
      expect(JSON.stringify(detail)).not.toContain(SECRET_MEET_URL)

      // Invite notification sent to teamUser (not creator, not otherUser), never contains meet_url
      const teamNotifs = (await listNotifications({ userId: fx.teamUserId, limit: 20 })).items
      const invite = teamNotifs.find((n) => n.title === 'Team Secret Sync')
      expect(invite).toBeTruthy()
      expect(invite!.type).toBe('meeting')
      expect(invite!.link).toBe('meetings')
      expect(invite!.message).not.toContain(SECRET_MEET_URL)
      expect(
        (await listNotifications({ userId: fx.otherUserId, limit: 20 })).items.some(
          (n) => n.title === 'Team Secret Sync'
        )
      ).toBe(false)

      // Non-audience user gets 404 on join & detail
      await expect(
        joinMeeting({
          viewerId: fx.otherUserId,
          viewerRole: 'user',
          meetingId: created.meeting.id
        })
      ).rejects.toMatchObject({ status: 404 })

      // Before start: join returns 403 not_open_yet (even for organizer/super_admin)
      await expect(
        joinMeeting({
          viewerId: fx.teamUserId,
          viewerRole: 'user',
          meetingId: created.meeting.id
        })
      ).rejects.toMatchObject({ status: 403, code: 'not_open_yet' })
      await expect(
        joinMeeting({
          viewerId: fx.saId,
          viewerRole: 'super_admin',
          meetingId: created.meeting.id
        })
      ).rejects.toMatchObject({ status: 403, code: 'not_open_yet' })

      // Move DB start_at to 1 second in the past -> live!
      await pool.query(
        `UPDATE meetings SET start_at = now() - interval '1 second' WHERE id = $1`,
        [created.meeting.id]
      )
      const joined = await joinMeeting({
        viewerId: fx.teamUserId,
        viewerRole: 'user',
        meetingId: created.meeting.id
      })
      expect(joined).toEqual({ meet_url: SECRET_MEET_URL })

      // Move DB end_at to 1 second in the past -> meeting_ended
      await pool.query(
        `UPDATE meetings SET start_at = now() - interval '2 hours', end_at = now() - interval '1 second' WHERE id = $1`,
        [created.meeting.id]
      )
      await expect(
        joinMeeting({
          viewerId: fx.teamUserId,
          viewerRole: 'user',
          meetingId: created.meeting.id
        })
      ).rejects.toMatchObject({ status: 403, code: 'meeting_ended' })

      // Cancel -> 403 cancelled & notification sent
      await cancelMeeting({
        meetingId: created.meeting.id,
        actorId: fx.adminAId,
        actorRole: 'admin'
      })
      await expect(
        joinMeeting({
          viewerId: fx.teamUserId,
          viewerRole: 'user',
          meetingId: created.meeting.id
        })
      ).rejects.toMatchObject({ status: 403, code: 'cancelled' })
      const cancelNotif = (
        await listNotifications({ userId: fx.teamUserId, limit: 20 })
      ).items.find((n) => n.title === 'Team Secret Sync (Cancelled)')
      expect(cancelNotif).toBeTruthy()
    } finally {
      await fx.cleanup()
    }
  })

  it('handles reschedule notifications, blocks changing start_at after start, search escaping, tabs, and clean audit logs', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createMeeting, listMeetings, updateMeeting } = await import(
        '../src/services/meetingService.js'
      )
      const { listNotifications } = await import('../src/services/notificationService.js')

      const s1 = new Date(Date.now() + 60 * 60 * 1000).toISOString()
      const e1 = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
      const s2 = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
      const e2 = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString()

      const m1 = await createMeeting({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: '100%_Review',
        description: 'Quarterly sync',
        start_at: s1,
        end_at: e1,
        audience_type: 'users',
        selected_user_ids: [fx.otherUserId]
      })
      await createMeeting({
        actorId: fx.saId,
        actorRole: 'super_admin',
        title: '1000XReview',
        description: 'Should not match escaped wildcards',
        start_at: s2,
        end_at: e2,
        audience_type: 'all'
      })

      // Reschedule m1 -> keeps existing meet_url and sends rescheduled notification without URL
      const newEnd = new Date(Date.now() + 2.5 * 60 * 60 * 1000).toISOString()
      const updatedM1 = await updateMeeting({
        meetingId: m1.meeting.id,
        actorId: fx.saId,
        actorRole: 'super_admin',
        end_at: newEnd
      })
      expect(updatedM1.meeting.meet_url).toBe(SECRET_MEET_URL)
      const otherNotifs = (await listNotifications({ userId: fx.otherUserId, limit: 20 })).items
      expect(otherNotifs.some((n) => n.title === '100%_Review (Rescheduled)')).toBe(true)
      expect(JSON.stringify(otherNotifs)).not.toContain(SECRET_MEET_URL)

      // Search escaping
      const searchRes = await listMeetings({
        viewerId: fx.otherUserId,
        viewerRole: 'user',
        tab: 'upcoming',
        page: 1,
        pageSize: 20,
        search: '100%_review'
      })
      expect(searchRes.total).toBe(1)
      expect(searchRes.items[0].id).toBe(m1.meeting.id)

      // Started meeting cannot change start_at
      await pool.query(
        `UPDATE meetings SET start_at = now() - interval '1 minute' WHERE id = $1`,
        [m1.meeting.id]
      )
      await expect(
        updateMeeting({
          meetingId: m1.meeting.id,
          actorId: fx.saId,
          actorRole: 'super_admin',
          start_at: s2
        })
      ).rejects.toMatchObject({ status: 400 })

      // Audit logs never contain meet_url, title, or description
      const auditRes = await pool.query<{ metadata: unknown }>(
        `SELECT metadata FROM audit_logs WHERE actor_id = $1 AND action LIKE 'meeting.%'`,
        [fx.saId]
      )
      const serialized = JSON.stringify(auditRes.rows)
      expect(serialized).not.toContain(SECRET_MEET_URL)
      expect(serialized).not.toContain('100%_Review')
      expect(serialized).not.toContain('Quarterly sync')
    } finally {
      await fx.cleanup()
    }
  })

  it('sends type="meeting" notifications on create and deletes only cancelled/ended meetings with audience cleanup', async () => {
    const fx = await setupUsersFixture()
    try {
      const { createMeeting, deleteMeeting } = await import('../src/services/meetingService.js')
      const { listNotifications } = await import('../src/services/notificationService.js')

      const startAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
      const endAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

      const created = await createMeeting({
        actorId: fx.adminAId,
        actorRole: 'admin',
        title: 'Selected Users Sync',
        description: 'Check notifications and delete',
        start_at: startAt,
        end_at: endAt,
        audience_type: 'users',
        selected_user_ids: [fx.teamUserId, fx.otherUserId]
      })

      // Every audience user gets one notification of type 'meeting' with link 'meetings' and no meet_url
      for (const uid of [fx.teamUserId, fx.otherUserId]) {
        const list = await listNotifications({ userId: uid, limit: 20 })
        const match = list.items.find((n) => n.title === 'Selected Users Sync')
        expect(match).toBeDefined()
        expect(match?.type).toBe('meeting')
        expect(match?.link).toBe('meetings')
        expect(JSON.stringify(match)).not.toContain(SECRET_MEET_URL)
      }

      // Upcoming meeting cannot be deleted -> 409
      await expect(
        deleteMeeting({
          meetingId: created.meeting.id,
          actorId: fx.adminAId,
          actorRole: 'admin'
        })
      ).rejects.toMatchObject({ status: 409 })

      // Mark meeting as ended and verify non-organizer admin gets 403
      await pool.query(
        `UPDATE meetings SET start_at = now() - interval '2 hours', end_at = now() - interval '1 hour' WHERE id = $1`,
        [created.meeting.id]
      )
      await expect(
        deleteMeeting({
          meetingId: created.meeting.id,
          actorId: fx.otherUserId,
          actorRole: 'admin'
        })
      ).rejects.toMatchObject({ status: 403 })

      // Organizer deletes ended meeting -> removes meeting & audience rows, keeps notifications
      await expect(
        deleteMeeting({
          meetingId: created.meeting.id,
          actorId: fx.adminAId,
          actorRole: 'admin'
        })
      ).resolves.toEqual({ deleted: true })

      const remainingAudience = await pool.query(
        `SELECT 1 FROM meeting_audience_users WHERE meeting_id = $1`,
        [created.meeting.id]
      )
      expect(remainingAudience.rows.length).toBe(0)

      const remainingNotifs = await listNotifications({ userId: fx.teamUserId, limit: 20 })
      expect(remainingNotifs.items.some((n) => n.title === 'Selected Users Sync')).toBe(true)
    } finally {
      await fx.cleanup()
    }
  })
})
