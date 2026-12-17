import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { createClient as createServerClient } from '@/lib/supabase/server'
import { sendTelegram } from '@/lib/telegram'
import { sendPushToUser } from '@/lib/push'
import { ORDER_STATUS_LABEL, PICKUP_LOCATIONS, itemsTotal, type OrderItem, type OrderStatus } from '@/lib/types'
import { getPriceForUser } from '@/lib/pricing'

const STATUS_EMOJI: Record<OrderStatus, string> = {
  confirmed: '✅', ready: '🎉', completed: '🏁', cancelled: '❌', pending: '⏳',
}

const STATUS_NOTE: Partial<Record<OrderStatus, string>> = {
  confirmed: 'ยืนยันออเดอร์แล้ว กำลังเตรียมไก่ให้เลยค่ะ 👩‍🍳',
  ready: 'ไก่พร้อมแล้ว! นัดรับได้เลยนะคะ 🐔',
  completed: 'ขอบคุณที่อุดหนุนนะคะ 💗',
  cancelled: 'ออเดอร์นี้ถูกยกเลิกแล้วค่ะ',
}

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

async function checkAdmin() {
  const supabase = await createServerClient()
  const { data: { user } } = await supabase.auth.getUser()
  return user?.email === process.env.ADMIN_EMAIL
}

export async function GET() {
  if (!await checkAdmin()) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('*')
    .order('created_at', { ascending: false })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json(data)
}

// The shop opens a bill on a customer's account — for chicken the shop had
// left over and handed to them without an order. It starts confirmed (the
// chicken already exists, so there is nothing for the customer to edit or
// cancel) and the customer is pinged to pay it from their phone.
export async function POST(req: NextRequest) {
  if (!await checkAdmin()) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { user_id, items, pickup_date, pickup_location, total_amount, note } = await req.json()

  if (typeof user_id !== 'string' || !user_id) {
    return NextResponse.json({ error: 'กรุณาเลือกลูกค้า' }, { status: 400 })
  }
  if (!Array.isArray(items) || items.length === 0 ||
      !(items as OrderItem[]).every(i => Number.isInteger(i.quantity) && i.quantity > 0)) {
    return NextResponse.json({ error: 'กรุณาใส่จำนวนอย่างน้อย 1 ชิ้น' }, { status: 400 })
  }
  if (typeof pickup_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(pickup_date)) {
    return NextResponse.json({ error: 'กรุณาเลือกวันที่' }, { status: 400 })
  }
  if (!(pickup_location in PICKUP_LOCATIONS)) {
    return NextResponse.json({ error: 'กรุณาเลือกจุดรับ' }, { status: 400 })
  }
  const override = total_amount === null || total_amount === undefined || total_amount === ''
    ? null : Number(total_amount)
  if (override !== null && !(Number.isFinite(override) && override >= 0)) {
    return NextResponse.json({ error: 'ยอดเงินไม่ถูกต้อง' }, { status: 400 })
  }

  const [{ data: authUser }, { data: profile }, { price: pricePerPiece }] = await Promise.all([
    supabaseAdmin.auth.admin.getUserById(user_id),
    supabaseAdmin.from('profiles').select('display_name, phone, telegram_chat_id').eq('id', user_id).maybeSingle(),
    getPriceForUser(supabaseAdmin, user_id),
  ])
  if (!authUser?.user) return NextResponse.json({ error: 'ไม่พบลูกค้า' }, { status: 404 })

  const meta = authUser.user.user_metadata ?? {}
  const customerName = profile?.display_name || meta.full_name || meta.name || authUser.user.email || 'ลูกค้า'
  const billItems = (items as OrderItem[]).map(i => ({
    quantity: i.quantity,
    pepper_level: i.pepper_level ?? 'normal',
    sesame_oil: !!i.sesame_oil,
    salt_level: i.salt_level ?? 'normal',
    half: !!i.half,
  }))
  const totalQty = billItems.reduce((s, i) => s + i.quantity, 0)
  const total = override ?? itemsTotal(billItems, pricePerPiece)

  const { data: order, error } = await supabaseAdmin
    .from('orders')
    .insert({
      customer_name: customerName,
      phone: profile?.phone || '-',
      quantity: totalQty,
      total_amount: total,
      delivery_type: 'pickup',
      pickup_location,
      pickup_date,
      note: typeof note === 'string' && note.trim() ? note.trim() : null,
      salt_level: null,
      no_pepper: billItems[0].pepper_level === 'none',
      sesame_oil: billItems[0].sesame_oil,
      items: billItems,
      status: 'confirmed',
      user_id,
    })
    .select('*').single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const shortId = order.id.slice(0, 6).toUpperCase()
  const summary = `${totalQty} ชิ้น · ${total.toLocaleString()} บาท`

  // Most customers have neither push nor Telegram on, so the bill also lands
  // in their chat thread: the แชท tab shows an unread badge the next time
  // they open the app.
  await supabaseAdmin.from('messages').insert({
    user_id,
    sender: 'admin',
    body: `🧾 ร้านเปิดบิล #${shortId} ให้นะคะ — ${summary}\nกดจ่ายได้ที่เมนู "ออเดอร์" หรือแบนเนอร์ "บิลรอชำระ" หน้าแรกได้เลยค่ะ ไม่ต้องสั่งใหม่ 💗`,
  })

  if (profile?.telegram_chat_id) {
    await sendTelegram(profile.telegram_chat_id, [
      `🧾 <b>GAI SEED VU</b>`,
      `ร้านเปิดบิล #${shortId} ให้คุณ`,
      `🐔 ${summary}`,
      `ชำระได้ที่เมนู "ออเดอร์ของฉัน" เลยค่ะ 💗`,
    ].join('\n'))
  }

  await sendPushToUser(supabaseAdmin, user_id, {
    title: `🧾 ร้านเปิดบิลให้คุณ — ${summary}`,
    body: 'แตะเพื่อสแกนจ่ายและแนบสลิปได้เลยค่ะ ไม่ต้องสั่งใหม่ 💗',
    url: `/order/${order.id}`,
    tag: `order-${order.id}`,
  })

  return NextResponse.json(order)
}

export async function PATCH(req: NextRequest) {
  if (!await checkAdmin()) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id, status } = await req.json()
  const { error } = await supabaseAdmin.from('orders').update({ status }).eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Notify customer via Telegram
  const { data: order } = await supabaseAdmin
    .from('orders')
    .select('id, customer_name, quantity, user_id')
    .eq('id', id)
    .single()

  if (order?.user_id) {
    const emoji = STATUS_EMOJI[status as OrderStatus] ?? '📦'
    const shortId = order.id.slice(0, 6).toUpperCase()
    const statusLabel = ORDER_STATUS_LABEL[status as OrderStatus]
    const note = STATUS_NOTE[status as OrderStatus]

    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('telegram_chat_id')
      .eq('id', order.user_id)
      .single()

    if (profile?.telegram_chat_id) {
      const msg = [
        `${emoji} <b>GAI SEED VU</b>`,
        `ออเดอร์ #${shortId} ของคุณ`,
        `สถานะ: <b>${statusLabel}</b>`,
        note ?? null,
      ].filter(Boolean).join('\n')
      await sendTelegram(profile.telegram_chat_id, msg)
    }

    await sendPushToUser(supabaseAdmin, order.user_id, {
      title: `${emoji} ออเดอร์ #${shortId} — ${statusLabel}`,
      body: note ?? `สถานะออเดอร์ของคุณเปลี่ยนเป็น "${statusLabel}" แล้วค่ะ`,
      url: `/account/orders/${order.id}`,
      tag: `order-${order.id}`,
    })
  }

  return NextResponse.json({ ok: true })
}
