import http from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import jwt from 'jsonwebtoken'
import { io as createSocketClient, type Socket as ClientSocket } from '../../time-tracker/node_modules/socket.io-client/build/esm/index.js'

const TEST_DB_URL = process.env.TEST_DATABASE_URL
const describePg = TEST_DB_URL ? describe : describe.skip

describePg('Notifications real-Postgres & Socket.IO integration', () => {
  let pool: pg.Pool

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB_URL
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-notifications-123456'
    const { initDb } = await import('../src/db.js')
    await initDb()
    pool = new pg.Pool({ connectionString: TEST_DB_URL })
  })

  afterAll(async () => {
    if (pool) await pool.end()
  })

  async function setupUsersFixture() {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const superAdminRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status, scope_mode)
       VALUES ($1, $2, 'hash', 'super_admin', true, 'active', 'all')
       RETURNING id`,
      [`notif-sa-${suffix}@example.com`, `AA Super ${suffix}`]
    )
    const adminRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status, scope_mode)
       VALUES ($1, $2, 'hash', 'admin', true, 'active', 'assigned')
       RETURNING id`,
      [`notif-adm-${suffix}@example.com`, `AB Admin ${suffix}`]
    )
    const adminId = adminRes.rows[0].id
    const inUserRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status, admin_id)
       VALUES ($1, $2, 'hash', 'user', true, 'active', $3)
       RETURNING id`,
      [`notif-in-${suffix}@example.com`, `AC InTeam ${suffix}`, adminId]
    )
    const outUserRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status)
       VALUES ($1, $2, 'hash', 'user', true, 'active')
       RETURNING id`,
      [`notif-out-${suffix}@example.com`, `AD OutTeam ${suffix}`]
    )
    const inactiveRes = await pool.query<{ id: string }>(
      `INSERT INTO users (email, name, password_hash, role, is_active, status)
       VALUES ($1, $2, 'hash', 'user', false, 'active')
       RETURNING id`,
      [`notif-off-${suffix}@example.com`, `AE Inactive ${suffix}`]
    )

    const allCreatedIds = [
      superAdminRes.rows[0].id,
      adminId,
      inUserRes.rows[0].id,
      outUserRes.rows[0].id,
      inactiveRes.rows[0].id
    ]

    return {
      suffix,
      superAdminId: superAdminRes.rows[0].id,
      adminId,
      inUserId: inUserRes.rows[0].id,
      outUserId: outUserRes.rows[0].id,
      inactiveId: inactiveRes.rows[0].id,
      cleanup: async () => {
        await pool.query(`DELETE FROM notifications WHERE user_id = ANY($1::uuid[])`, [allCreatedIds])
        await pool.query(`DELETE FROM audit_logs WHERE actor_id = ANY($1::uuid[])`, [allCreatedIds])
        await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [allCreatedIds])
      }
    }
  }

  it('keyset pagination preserves microseconds and handles identical timestamps cleanly', async () => {
    const fx = await setupUsersFixture()
    try {
      const { listNotifications } = await import('../src/services/notificationService.js')

      // Insert 3 rows: two with identical timestamp, one differing by 1 microsecond
      const r1 = await pool.query<{ id: string }>(
        `INSERT INTO notifications (user_id, type, title, message, created_at)
         VALUES ($1, 'custom_message', 'T1', 'M1', '2026-12-17 10:00:00.000001+00'::timestamptz)
         RETURNING id`,
        [fx.inUserId]
      )
      const r2 = await pool.query<{ id: string }>(
        `INSERT INTO notifications (user_id, type, title, message, created_at)
         VALUES ($1, 'custom_message', 'T2', 'M2', '2026-12-17 10:00:00.000002+00'::timestamptz)
         RETURNING id`,
        [fx.inUserId]
      )
      const r3 = await pool.query<{ id: string }>(
        `INSERT INTO notifications (user_id, type, title, message, created_at)
         VALUES ($1, 'custom_message', 'T3', 'M3', '2026-12-17 10:00:00.000002+00'::timestamptz)
         RETURNING id`,
        [fx.inUserId]
      )

      const page1 = await listNotifications({ userId: fx.inUserId, limit: 2 })
      expect(page1.items).toHaveLength(2)
      expect(page1.next_cursor).toBeTruthy()
      // Both .000002 rows come first, ordered by id DESC
      const expectedFirstTwo = [r2.rows[0].id, r3.rows[0].id].sort().reverse()
      expect(page1.items.map((i) => i.id)).toEqual(expectedFirstTwo)

      const page2 = await listNotifications({
        userId: fx.inUserId,
        limit: 2,
        cursor: page1.next_cursor!
      })
      expect(page2.items.map((i) => i.id)).toEqual([r1.rows[0].id])
      expect(page2.next_cursor).toBeNull()
    } finally {
      await fx.cleanup()
    }
  })

  it('enforces own-rows-only, idempotent markRead, readAll, unreadCount, audiences, preview parity, recipients without email, and audit without message', async () => {
    const fx = await setupUsersFixture()
    try {
      const {
        getUnreadCount,
        listNotificationRecipients,
        listNotifications,
        markAllNotificationsRead,
        markNotificationRead,
        previewSendNotification,
        sendNotification
      } = await import('../src/services/notificationService.js')

      // 1. my_team for admin includes only inUserId; super_admin gets 400
      const teamPreview = await previewSendNotification({
        senderId: fx.adminId,
        senderRole: 'admin',
        audience: 'my_team'
      })
      expect(teamPreview.recipient_count).toBe(1)

      await expect(
        previewSendNotification({
          senderId: fx.superAdminId,
          senderRole: 'super_admin',
          audience: 'my_team'
        })
      ).rejects.toMatchObject({ status: 400 })

      const teamSend = await sendNotification({
        senderId: fx.adminId,
        senderName: 'Admin One',
        senderRole: 'admin',
        title: 'Team Update',
        message: 'Sensitive message body must not be audited',
        link: 'leave',
        audience: 'my_team'
      })
      expect(teamSend.sent_count).toBe(teamPreview.recipient_count)

      // 2. Admin can reach out-of-team users with 'users', excludes sender + inactive
      const usersPreview = await previewSendNotification({
        senderId: fx.adminId,
        senderRole: 'admin',
        audience: 'users',
        userIds: [fx.adminId, fx.outUserId, fx.inactiveId]
      })
      expect(usersPreview).toEqual({ recipient_count: 1, excluded_count: 2 })

      const usersSend = await sendNotification({
        senderId: fx.adminId,
        senderName: 'Admin One',
        senderRole: 'admin',
        title: 'Direct Ping',
        message: 'Hello out of scope user',
        audience: 'users',
        userIds: [fx.adminId, fx.outUserId, fx.inactiveId]
      })
      expect(usersSend).toEqual({ sent_count: 1, excluded_count: 2 })

      // 3. 'all' excludes sender
      const allPreview = await previewSendNotification({
        senderId: fx.adminId,
        senderRole: 'admin',
        audience: 'all'
      })
      const allSend = await sendNotification({
        senderId: fx.adminId,
        senderName: 'Admin One',
        senderRole: 'admin',
        title: 'Org Announcement',
        message: 'All hands',
        audience: 'all'
      })
      expect(allSend.sent_count).toBe(allPreview.recipient_count)
      const adminList = await listNotifications({ userId: fx.adminId, limit: 20 })
      expect(adminList.items).toHaveLength(3)
      expect(adminList.items.every((n) => n.read_at !== null && n.sender_id === fx.adminId)).toBe(true)
      expect((await getUnreadCount(fx.adminId)).unread_count).toBe(0)

      // 4. Own-rows-only + idempotent markRead + readAll + unreadCount
      const inList = await listNotifications({ userId: fx.inUserId, limit: 20 })
      expect(inList.items.length).toBe(2)
      expect((await getUnreadCount(fx.inUserId)).unread_count).toBe(2)

      await expect(
        markNotificationRead({ userId: fx.outUserId, notificationId: inList.items[0].id })
      ).rejects.toMatchObject({ status: 404 })

      const read1 = await markNotificationRead({
        userId: fx.inUserId,
        notificationId: inList.items[0].id
      })
      expect(read1.unread_count).toBe(1)
      const read1Again = await markNotificationRead({
        userId: fx.inUserId,
        notificationId: inList.items[0].id
      })
      expect(read1Again.unread_count).toBe(1)

      const readAll = await markAllNotificationsRead(fx.inUserId)
      expect(readAll).toEqual({ updated_count: 1, unread_count: 0 })

      // 5. Recipients picker returns no email and excludes inactive users
      const rec = await listNotificationRecipients({ search: fx.suffix, limit: 50 })
      expect(rec.items.some((r) => r.id === fx.inactiveId)).toBe(false)
      expect(rec.items.some((r) => r.id === fx.outUserId)).toBe(true)
      for (const item of rec.items) {
        expect('email' in item).toBe(false)
      }

      // 6. Audit log has no message text
      const auditRes = await pool.query<{ metadata: Record<string, unknown> }>(
        `SELECT metadata FROM audit_logs WHERE actor_id = $1 AND action = 'notification.send'`,
        [fx.adminId]
      )
      expect(auditRes.rows.length).toBeGreaterThanOrEqual(3)
      for (const row of auditRes.rows) {
        expect(JSON.stringify(row.metadata)).not.toContain('Sensitive message body')
        expect(row.metadata).not.toHaveProperty('message')
      }
    } finally {
      await fx.cleanup()
    }
  })

  it('hooks: leave & holiday hooks emit 1 per event, exclude actor on holiday, never leak reason/review_note, and rolled-back event creates nothing', async () => {
    const fx = await setupUsersFixture()
    try {
      const { applyLeave, approveLeave, createHoliday } = await import(
        '../src/services/leaveService.js'
      )
      const { listNotifications } = await import('../src/services/notificationService.js')

      const casualRes = await pool.query<{ id: string }>(
        `SELECT id FROM leave_types WHERE code = 'casual'`
      )
      const casualId = casualRes.rows[0].id

      // 1. Rolled-back applyLeave (past date) creates no notification
      await expect(
        applyLeave({
          userId: fx.inUserId,
          leaveTypeId: casualId,
          startDate: '2020-01-01',
          endDate: '2020-01-01',
          startHalf: 'full',
          endHalf: 'full',
          reason: 'TOP_SECRET_REASON'
        })
      ).rejects.toMatchObject({ status: 400 })
      expect((await listNotifications({ userId: fx.adminId, limit: 20 })).items).toHaveLength(0)

      // 2. Valid applyLeave notifies assigned admin + super_admin, never leaks reason
      const tomorrow = new Date(Date.now() + 2 * 86_400_000)
      while (tomorrow.getUTCDay() === 0 || tomorrow.getUTCDay() === 6) {
        tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
      }
      const leaveDate = tomorrow.toISOString().slice(0, 10)

      const applied = await applyLeave({
        userId: fx.inUserId,
        leaveTypeId: casualId,
        startDate: leaveDate,
        endDate: leaveDate,
        startHalf: 'full',
        endHalf: 'full',
        reason: 'TOP_SECRET_REASON'
      })

      const adminInbox = await listNotifications({ userId: fx.adminId, limit: 20 })
      expect(adminInbox.items.some((n) => n.type === 'leave_applied' && n.sender_id === null)).toBe(true)
      expect(JSON.stringify(adminInbox.items)).not.toContain('TOP_SECRET_REASON')

      // 3. approveLeave notifies employee, never leaks review_note
      await approveLeave({
        requestId: applied.request.id,
        actorId: fx.adminId,
        actorRole: 'admin',
        actorScopeMode: 'assigned',
        note: 'PRIVATE_REVIEW_NOTE'
      })
      const empInbox = await listNotifications({ userId: fx.inUserId, limit: 20 })
      expect(empInbox.items.some((n) => n.type === 'leave_approved' && n.sender_id === null)).toBe(true)
      expect(JSON.stringify(empInbox.items)).not.toContain('PRIVATE_REVIEW_NOTE')
      expect(JSON.stringify(empInbox.items)).not.toContain('TOP_SECRET_REASON')

      // 4. Holiday range create sends ONE notification (not per day) and excludes actor
      await createHoliday({
        start_date: '2027-03-01',
        end_date: '2027-03-03',
        name: 'Spring Break',
        actorId: fx.superAdminId
      })
      const empHolidays = (await listNotifications({ userId: fx.inUserId, limit: 20 })).items.filter(
        (n) => n.type === 'holiday_changed'
      )
      expect(empHolidays).toHaveLength(1)
      expect(empHolidays[0].sender_id).toBeNull()
      expect(empHolidays[0].sender_name).toBeNull()
      const actorHolidays = (
        await listNotifications({ userId: fx.superAdminId, limit: 20 })
      ).items.filter((n) => n.type === 'holiday_changed')
      expect(actorHolidays).toHaveLength(0)
    } finally {
      await pool.query(
        `DELETE FROM holidays WHERE holiday_date >= '2027-03-01'::date AND holiday_date <= '2027-03-03'::date`
      )
      await pool.query(`DELETE FROM leave_requests WHERE user_id = $1`, [fx.inUserId])
      await pool.query(`DELETE FROM leave_balances WHERE user_id = $1`, [fx.inUserId])
      await fx.cleanup()
    }
  })

  it('hooks: admin-applicant leave_applied notifies only super_admins (excludes scope-all admin, admin_id admin, and applicant), and approve/reject/cancel notify only applicant', async () => {
    const fx = await setupUsersFixture()
    const scopeAllAdminId = crypto.randomUUID()
    try {
      const { applyLeave, approveLeave, rejectLeave, cancelLeave } = await import(
        '../src/services/leaveService.js'
      )
      const { listNotifications } = await import('../src/services/notificationService.js')

      // Create an active scope_mode='all' admin and assign fx.otherAdminId as fx.adminId's admin_id
      await pool.query(
        `INSERT INTO users (id, email, name, password_hash, role, scope_mode, is_active)
         VALUES ($1, $2, 'ScopeAll Admin', 'hash', 'admin', 'all', true)`,
        [scopeAllAdminId, `sa-scopeall-${scopeAllAdminId}@test.local`]
      )
      await pool.query(`UPDATE users SET admin_id = $2 WHERE id = $1`, [fx.adminId, fx.otherAdminId])

      const casualRes = await pool.query<{ id: string }>(
        `SELECT id FROM leave_types WHERE code = 'casual'`
      )
      const casualId = casualRes.rows[0].id

      const day1 = new Date(Date.now() + 2 * 86_400_000)
      while (day1.getUTCDay() === 0 || day1.getUTCDay() === 6) {
        day1.setUTCDate(day1.getUTCDate() + 1)
      }
      const date1 = day1.toISOString().slice(0, 10)

      const day2 = new Date(day1.getTime() + 86_400_000)
      while (day2.getUTCDay() === 0 || day2.getUTCDay() === 6) {
        day2.setUTCDate(day2.getUTCDate() + 1)
      }
      const date2 = day2.toISOString().slice(0, 10)

      // 1. applyLeave by admin -> only super_admin gets leave_applied (not scopeAllAdmin, not otherAdminId, not applicant)
      const adminApplied1 = await applyLeave({
        userId: fx.adminId,
        leaveTypeId: casualId,
        startDate: date1,
        endDate: date1,
        startHalf: 'full',
        endHalf: 'full',
        reason: 'ADMIN_SECRET_REASON'
      })
      const saLeaveNotifs = (
        await listNotifications({ userId: fx.superAdminId, limit: 20 })
      ).items.filter((n) => n.type === 'leave_applied')
      expect(saLeaveNotifs.length).toBeGreaterThanOrEqual(1)
      expect(
        (await listNotifications({ userId: scopeAllAdminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_applied'
        )
      ).toHaveLength(0)
      expect(
        (await listNotifications({ userId: fx.otherAdminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_applied'
        )
      ).toHaveLength(0)
      expect(
        (await listNotifications({ userId: fx.adminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_applied'
        )
      ).toHaveLength(0)

      // 2. approveLeave by super_admin -> notifies admin applicant (leave_approved), not other admins
      await approveLeave({
        requestId: adminApplied1.request.id,
        actorId: fx.superAdminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all'
      })
      expect(
        (await listNotifications({ userId: fx.adminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_approved'
        )
      ).toHaveLength(1)
      expect(
        (await listNotifications({ userId: scopeAllAdminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_approved'
        )
      ).toHaveLength(0)

      // 3. cancelLeave by super_admin -> notifies admin applicant (leave_cancelled), not other admins
      await cancelLeave({
        requestId: adminApplied1.request.id,
        actorId: fx.superAdminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all'
      })
      expect(
        (await listNotifications({ userId: fx.adminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_cancelled'
        )
      ).toHaveLength(1)
      expect(
        (await listNotifications({ userId: scopeAllAdminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_cancelled'
        )
      ).toHaveLength(0)

      // 4. rejectLeave by super_admin -> notifies admin applicant (leave_rejected), not other admins
      const adminApplied2 = await applyLeave({
        userId: fx.adminId,
        leaveTypeId: casualId,
        startDate: date2,
        endDate: date2,
        startHalf: 'full',
        endHalf: 'full',
        reason: 'ADMIN_SECRET_REASON_2'
      })
      await rejectLeave({
        requestId: adminApplied2.request.id,
        actorId: fx.superAdminId,
        actorRole: 'super_admin',
        actorScopeMode: 'all'
      })
      expect(
        (await listNotifications({ userId: fx.adminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_rejected'
        )
      ).toHaveLength(1)
      expect(
        (await listNotifications({ userId: scopeAllAdminId, limit: 20 })).items.filter(
          (n) => n.type === 'leave_rejected'
        )
      ).toHaveLength(0)

      await pool.query(`DELETE FROM leave_requests WHERE user_id = $1`, [fx.adminId])
      await pool.query(`DELETE FROM leave_balances WHERE user_id = $1`, [fx.adminId])
    } finally {
      await pool.query(`DELETE FROM users WHERE id = $1`, [scopeAllAdminId]).catch(() => {})
      await fx.cleanup()
    }
  })

  it('search: matches title/message case-insensitively, escapes %_\\, isolates own rows, keeps unread count intact, and binds cursor to search', async () => {
    const fx = await setupUsersFixture()
    try {
      const { getUnreadCount, listNotifications } = await import(
        '../src/services/notificationService.js'
      )

      await pool.query(
        `INSERT INTO notifications (user_id, type, title, message, created_at)
         VALUES
           ($1, 'custom_message', '100% Bonus_Plan', 'Details in portal', '2026-12-20 10:00:01+00'::timestamptz),
           ($1, 'custom_message', 'Regular Sync', 'Review 100% Bonus_Plan notes', '2026-12-20 10:00:02+00'::timestamptz),
           ($1, 'custom_message', 'Other Notice', 'Unrelated 1000 BonusXPlan', '2026-12-20 10:00:03+00'::timestamptz),
           ($2, 'custom_message', '100% Bonus_Plan', 'For outUser only', '2026-12-20 10:00:04+00'::timestamptz)`,
        [fx.inUserId, fx.outUserId]
      )

      // Unread count is NOT affected by search
      expect((await getUnreadCount(fx.inUserId)).unread_count).toBe(3)

      // Wildcard escaping: '100% Bonus_Plan' must NOT match '1000 BonusXPlan'
      const page1 = await listNotifications({
        userId: fx.inUserId,
        limit: 1,
        search: '  100% bonus_plan  '
      })
      expect(page1.items).toHaveLength(1)
      expect(page1.items[0].title).toBe('Regular Sync')
      expect(page1.next_cursor).toBeTruthy()

      // Cursor works for same search
      const page2 = await listNotifications({
        userId: fx.inUserId,
        limit: 1,
        cursor: page1.next_cursor!,
        search: '100% bonus_plan'
      })
      expect(page2.items).toHaveLength(1)
      expect(page2.items[0].title).toBe('100% Bonus_Plan')
      expect(page2.next_cursor).toBeNull()

      // Cursor from one search MUST NOT be reused for another search or empty search
      await expect(
        listNotifications({
          userId: fx.inUserId,
          limit: 1,
          cursor: page1.next_cursor!,
          search: 'Different'
        })
      ).rejects.toMatchObject({ status: 400 })
      await expect(
        listNotifications({
          userId: fx.inUserId,
          limit: 1,
          cursor: page1.next_cursor!
        })
      ).rejects.toMatchObject({ status: 400 })
    } finally {
      await fx.cleanup()
    }
  })

  it('sender pre-read copy: inserts one read row for sender, keeps unread_count unchanged, creates single row when sender is in userIds, and emits no socket event to sender', async () => {
    const fx = await setupUsersFixture()
    const { createApp } = await import('../src/app.js')
    const { closeSocketServer, initSocketServer } = await import('../src/socket.js')
    const { sendNotification, listNotifications, getUnreadCount } = await import(
      '../src/services/notificationService.js'
    )

    const app = createApp()
    const server = http.createServer(app)
    initSocketServer(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const secret = process.env.JWT_SECRET!

    const adminToken = jwt.sign(
      { sub: fx.adminId, role: 'admin', did: 'test-device-sender', type: 'access' },
      secret,
      { expiresIn: '1h' }
    )
    const userToken = jwt.sign(
      { sub: fx.inUserId, role: 'user', did: 'test-device-recip', type: 'access' },
      secret,
      { expiresIn: '1h' }
    )

    const sAdmin = createSocketClient(baseUrl, {
      path: '/socket.io',
      auth: { token: adminToken },
      reconnection: false
    })
    const sUser = createSocketClient(baseUrl, {
      path: '/socket.io',
      auth: { token: userToken },
      reconnection: false
    })

    try {
      await Promise.all([
        new Promise<void>((r, rej) => {
          sAdmin.on('connect', () => r())
          sAdmin.on('connect_error', (err) => rej(err))
        }),
        new Promise<void>((r, rej) => {
          sUser.on('connect', () => r())
          sUser.on('connect_error', (err) => rej(err))
        })
      ])

      const adminEvents: unknown[] = []
      const userEvents: unknown[] = []
      sAdmin.on('notification:new', (p) => adminEvents.push(p))
      sUser.on('notification:new', (p) => userEvents.push(p))

      const sendRes = await sendNotification({
        senderId: fx.adminId,
        senderName: 'Admin Sender',
        senderRole: 'admin',
        title: 'Admin Meeting',
        message: 'Body for team',
        audience: 'users',
        type: 'meeting',
        userIds: [fx.adminId, fx.inUserId, fx.outUserId]
      })
      expect(sendRes.sent_count).toBe(2)

      await new Promise((r) => setTimeout(r, 150))
      expect(adminEvents).toHaveLength(0)
      expect(userEvents).toHaveLength(1)

      // Sender has exactly ONE copy, already read, unread count unchanged
      const adminInbox = await listNotifications({ userId: fx.adminId, limit: 20 })
      const senderCopies = adminInbox.items.filter((n) => n.title === 'Admin Meeting')
      expect(senderCopies).toHaveLength(1)
      expect(senderCopies[0].read_at).not.toBeNull()
      expect(senderCopies[0].sender_id).toBe(fx.adminId)
      expect(senderCopies[0].type).toBe('meeting')
      expect((await getUnreadCount(fx.adminId)).unread_count).toBe(0)

      // Recipients still receive unread normally
      const inInbox = await listNotifications({ userId: fx.inUserId, limit: 20 })
      expect(inInbox.items.some((n) => n.title === 'Admin Meeting' && n.read_at === null)).toBe(true)
      expect((await getUnreadCount(fx.inUserId)).unread_count).toBe(1)
    } finally {
      sAdmin.disconnect()
      sUser.disconnect()
      await closeSocketServer()
      server.closeAllConnections?.()
      await new Promise<void>((r) => server.close(() => r()))
      await fx.cleanup()
    }
  }, 15000)

  it('real Socket.IO: enforces JWT auth, isolates rooms per user, and disconnects deactivated users', async () => {
    const fx = await setupUsersFixture()
    const { createApp } = await import('../src/app.js')
    const { closeSocketServer, disconnectUserSockets, initSocketServer } = await import(
      '../src/socket.js'
    )
    const { sendNotification } = await import('../src/services/notificationService.js')

    const app = createApp()
    const server = http.createServer(app)
    initSocketServer(server)

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`
    const secret = process.env.JWT_SECRET!

    const makeToken = (userId: string, expiresIn: number | string = '1h') =>
      jwt.sign({ sub: userId, role: 'user', did: 'test-device-1', type: 'access' }, secret, {
        expiresIn: expiresIn as jwt.SignOptions['expiresIn']
      })

    const sockets: ClientSocket[] = []
    try {
      // 1. Missing token rejected
      await expect(
        new Promise<void>((resolve, reject) => {
          const s = createSocketClient(baseUrl, { path: '/socket.io', reconnection: false })
          sockets.push(s)
          s.on('connect', () => resolve())
          s.on('connect_error', (err) => reject(err))
        })
      ).rejects.toThrow(/missing token|Unauthorized/i)

      // 2. Expired token rejected
      const expiredToken = jwt.sign(
        {
          sub: fx.inUserId,
          role: 'user',
          did: 'test-device-1',
          type: 'access',
          exp: Math.floor(Date.now() / 1000) - 60
        },
        secret
      )
      await expect(
        new Promise<void>((resolve, reject) => {
          const s = createSocketClient(baseUrl, {
            path: '/socket.io',
            auth: { token: expiredToken },
            reconnection: false
          })
          sockets.push(s)
          s.on('connect', () => resolve())
          s.on('connect_error', (err) => reject(err))
        })
      ).rejects.toThrow(/Unauthorized/i)

      // 3. Valid tokens for inUserId & outUserId connect and receive ONLY own room events
      const sIn = createSocketClient(baseUrl, {
        path: '/socket.io',
        auth: { token: makeToken(fx.inUserId) },
        reconnection: false
      })
      const sOut = createSocketClient(baseUrl, {
        path: '/socket.io',
        auth: { token: makeToken(fx.outUserId) },
        reconnection: false
      })
      sockets.push(sIn, sOut)

      await Promise.all([
        new Promise<void>((r, rej) => {
          sIn.on('connect', () => r())
          sIn.on('connect_error', (err) => rej(err))
        }),
        new Promise<void>((r, rej) => {
          sOut.on('connect', () => r())
          sOut.on('connect_error', (err) => rej(err))
        })
      ])

      const inEvents: unknown[] = []
      const outEvents: unknown[] = []
      sIn.on('notification:new', (p) => inEvents.push(p))
      sOut.on('notification:new', (p) => outEvents.push(p))

      await sendNotification({
        senderId: fx.adminId,
        senderName: 'Admin',
        senderRole: 'admin',
        title: 'Private Ping',
        message: 'For inUser only',
        audience: 'users',
        userIds: [fx.inUserId]
      })

      await new Promise((r) => setTimeout(r, 150))
      expect(inEvents).toHaveLength(1)
      expect(outEvents).toHaveLength(0)

      // 4. disconnectUserSockets disconnects active socket
      const disconnected = new Promise<void>((r) => sIn.on('disconnect', () => r()))
      await disconnectUserSockets(fx.inUserId)
      await disconnected
    } finally {
      for (const s of sockets) s.disconnect()
      await closeSocketServer()
      server.closeAllConnections?.()
      await new Promise<void>((r) => server.close(() => r()))
      await fx.cleanup()
    }
  }, 15000)
})
