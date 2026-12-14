'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import toast from 'react-hot-toast'
import { MapPin, Truck, ExternalLink, RefreshCw, ToggleLeft, ToggleRight, LogOut, Users, ClipboardList, Tag, X, ChefHat, CalendarOff, Trash2, AlertTriangle, MessageCircle, Receipt, Plus, Minus } from 'lucide-react'
import { PICKUP_LOCATIONS, ORDER_STATUS_LABEL, PRICE_PER_PIECE, SIGNUP_CODE_PRICE, PEPPER_LEVEL_LABEL, ITEM_SALT_LEVEL_LABEL, getOrderItems, itemLabel, itemsTotal, formatOrderedAt, findDuplicates, type Order, type OrderItem, type OrderStatus, type PickupLocation } from '@/lib/types'
import { createClient } from '@/lib/supabase/client'
import InstallPrompt from '@/components/InstallPrompt'
import PushToggle from '@/components/PushToggle'
import AdminChat, { type ChatThread, type ChatCustomer, type ChatTarget } from '@/components/AdminChat'

const STATUS_COLORS: Record<OrderStatus, { bg: string; text: string }> = {
  pending:   { bg: '#ffd6d6', text: '#c0392b' },
  confirmed: { bg: '#d6e8ff', text: '#1a5eb8' },
  ready:     { bg: '#fff3cd', text: '#b8860b' },
  completed: { bg: '#d4edda', text: '#1a7a3c' },
  cancelled: { bg: '#e2e3e5', text: '#555' },
}

const STATUS_FLOW: OrderStatus[] = ['pending', 'confirmed', 'ready', 'completed']

interface BillForm {
  userId: string
  items: OrderItem[]
  date: string
  location: PickupLocation
  /** Blank = the customer's normal per-piece price. */
  total: string
  note: string
}

const newBillItem = (): OrderItem => ({ quantity: 1, pepper_level: 'normal', sesame_oil: false, salt_level: 'normal', half: false })

function todayTH(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' })
}

interface Profile {
  id: string
  email: string
  display_name: string
  phone: string
  created_at: string
  has_push?: boolean
  has_telegram?: boolean
}

interface CustomerSummary {
  name: string
  phone: string
  email: string
  userId: string | null
  orders: Order[]
  totalOrders: number
  totalPieces: number
  totalSpent: number
  joinedAt: string | null
}

interface CustomerPricing {
  id: string
  user_id: string
  price_per_piece: number
  expires_at: string | null
  note: string | null
}

function buildCustomers(orders: Order[], profiles: Profile[]): CustomerSummary[] {
  const map = new Map<string, CustomerSummary>()

  // Seed from profiles first
  for (const p of profiles) {
    map.set(p.id, {
      name: p.display_name || '(ยังไม่ได้ตั้งชื่อ)',
      phone: p.phone || '—',
      email: p.email || '',
      userId: p.id,
      orders: [],
      totalOrders: 0,
      totalPieces: 0,
      totalSpent: 0,
      joinedAt: p.created_at,
    })
  }

  // Merge orders in
  for (const o of orders) {
    const key = o.user_id ?? `guest__${o.customer_name}__${o.phone}`
    if (!map.has(key)) {
      map.set(key, { name: o.customer_name, phone: o.phone, email: '', userId: o.user_id ?? null, orders: [], totalOrders: 0, totalPieces: 0, totalSpent: 0, joinedAt: null })
    }
    const c = map.get(key)!
    if (o.user_id && c.name === '(ยังไม่ได้ตั้งชื่อ)' && o.customer_name) c.name = o.customer_name
    c.orders.push(o)
    c.totalOrders++
    c.totalPieces += o.quantity
    if (o.status !== 'cancelled') c.totalSpent += o.total_amount
  }

  return Array.from(map.values()).sort((a, b) => b.totalOrders - a.totalOrders)
}

export default function AdminDashboard() {
  const router = useRouter()
  const [orders, setOrders] = useState<Order[]>([])
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [accepting, setAccepting] = useState(true)
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<'orders' | 'summary' | 'customers' | 'calendar' | 'chat'>('orders')
  const [chatUnread, setChatUnread] = useState(0)
  const [chatTarget, setChatTarget] = useState<ChatTarget | null>(null)
  const [filter, setFilter] = useState<OrderStatus | 'all'>('all')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [expandedCustomer, setExpandedCustomer] = useState<string | null>(null)
  const [pricingMap, setPricingMap] = useState<Record<string, CustomerPricing>>({})
  const [pricingForm, setPricingForm] = useState<{ userId: string; price: string; expires_at: string; note: string } | null>(null)
  const [pricingLoading, setPricingLoading] = useState(false)
  const [shop, setShop] = useState({ price_per_piece: PRICE_PER_PIECE, signup_code: '', signup_code_price: SIGNUP_CODE_PRICE })
  const [shopForm, setShopForm] = useState({ price_per_piece: '', signup_code: '', signup_code_price: '' })
  const [shopLoading, setShopLoading] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<CustomerSummary | null>(null)
  const [deleteLoading, setDeleteLoading] = useState(false)
  const [blockedDates, setBlockedDates] = useState<{ id: string; start_date: string; end_date: string; note: string | null }[]>([])
  const [newBlock, setNewBlock] = useState({ start_date: '', end_date: '', note: '' })
  const [editBlock, setEditBlock] = useState<{ id: string; start_date: string; end_date: string; note: string } | null>(null)
  const [blockLoading, setBlockLoading] = useState(false)
  const [billForm, setBillForm] = useState<BillForm | null>(null)
  const [billLoading, setBillLoading] = useState(false)

  // Everyone the shop can write to first, for the chat tab's customer picker.
  const chatCustomers = useMemo<ChatCustomer[]>(() => profiles.map(p => ({
    id: p.id,
    name: p.display_name || '(ยังไม่ได้ตั้งชื่อ)',
    phone: p.phone || '',
    email: p.email || '',
    has_push: p.has_push ?? false,
    has_telegram: p.has_telegram ?? false,
  })), [profiles])

  /** Opens the chat tab on one customer, optionally with the message started. */
  function chatWith(userId: string, prefill?: string) {
    setChatTarget({ userId, prefill })
    setTab('chat')
  }

  const clearChatTarget = useCallback(() => setChatTarget(null), [])

  async function fetchData() {
    setLoading(true)
    const [ordersRes, settingsRes, pricingRes, profilesRes, blockedRes, chatRes] = await Promise.all([
      fetch('/api/admin/orders'),
      fetch('/api/admin/settings'),
      fetch('/api/admin/customer-pricing'),
      fetch('/api/admin/profiles'),
      fetch('/api/admin/blocked-dates'),
      fetch('/api/admin/chat'),
    ])
    if (ordersRes.status === 401) { router.push('/admin/login'); return }
    const [ordersData, settingsData, pricingData, profilesData, blockedData, chatData] = await Promise.all([
      ordersRes.json(), settingsRes.json(), pricingRes.json(), profilesRes.json(), blockedRes.json(), chatRes.json(),
    ])
    setChatUnread(Array.isArray(chatData)
      ? (chatData as ChatThread[]).reduce((s, t) => s + t.unread, 0)
      : 0)
    setOrders(ordersData)
    setProfiles(Array.isArray(profilesData) ? profilesData : [])
    setAccepting(settingsData.is_accepting_orders ?? true)
    applyShop(settingsData)
    const pm: Record<string, CustomerPricing> = {}
    if (Array.isArray(pricingData)) pricingData.forEach((p: CustomerPricing) => { pm[p.user_id] = p })
    setPricingMap(pm)
    setBlockedDates(Array.isArray(blockedData) ? blockedData : [])
    setLoading(false)
  }

  function applyShop(d: { price_per_piece?: number; signup_code?: string | null; signup_code_price?: number }) {
    const next = {
      price_per_piece: d.price_per_piece ?? PRICE_PER_PIECE,
      signup_code: d.signup_code ?? '',
      signup_code_price: d.signup_code_price ?? SIGNUP_CODE_PRICE,
    }
    setShop(next)
    setShopForm({ price_per_piece: String(next.price_per_piece), signup_code: next.signup_code, signup_code_price: String(next.signup_code_price) })
  }

  async function saveShop() {
    const price = parseInt(shopForm.price_per_piece)
    const codePrice = parseInt(shopForm.signup_code_price)
    if (!(price > 0)) return toast.error('กรุณากรอกราคาปกติ')
    if (!(codePrice > 0)) return toast.error('กรุณากรอกราคาโค้ด')
    setShopLoading(true)
    const res = await fetch('/api/admin/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ price_per_piece: price, signup_code: shopForm.signup_code, signup_code_price: codePrice }),
    })
    const d = await res.json()
    if (res.ok) {
      applyShop(d)
      toast.success('บันทึกราคาและโค้ดแล้ว')
    } else {
      toast.error(d.error || 'บันทึกไม่สำเร็จ')
    }
    setShopLoading(false)
  }

  async function savePricing() {
    if (!pricingForm) return
    setPricingLoading(true)
    const res = await fetch('/api/admin/customer-pricing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: pricingForm.userId,
        price_per_piece: parseInt(pricingForm.price),
        expires_at: pricingForm.expires_at || null,
        note: pricingForm.note || null,
      }),
    })
    if (res.ok) {
      toast.success('บันทึกราคาพิเศษแล้ว')
      setPricingForm(null)
      fetchData()
    }
    setPricingLoading(false)
  }

  async function addBlockedDate() {
    if (!newBlock.start_date) return toast.error('กรุณาเลือกวันเริ่ม')
    setBlockLoading(true)
    const end = newBlock.end_date || newBlock.start_date
    const res = await fetch('/api/admin/blocked-dates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ start_date: newBlock.start_date, end_date: end, note: newBlock.note || null }),
    })
    if (res.ok) {
      toast.success('เพิ่มวันหยุดแล้ว')
      setNewBlock({ start_date: '', end_date: '', note: '' })
      fetchData()
    }
    setBlockLoading(false)
  }

  async function saveEditBlock() {
    if (!editBlock) return
    setBlockLoading(true)
    const res = await fetch('/api/admin/blocked-dates', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(editBlock),
    })
    if (res.ok) {
      toast.success('แก้ไขแล้ว')
      setEditBlock(null)
      fetchData()
    }
    setBlockLoading(false)
  }

  async function removeBlockedDate(id: string) {
    await fetch('/api/admin/blocked-dates', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    })
    toast.success('ลบวันหยุดแล้ว')
    fetchData()
  }

  async function deleteCustomer() {
    if (!deleteTarget?.userId) return
    setDeleteLoading(true)
    const res = await fetch('/api/admin/profiles', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: deleteTarget.userId }),
    })
    const d = await res.json().catch(() => ({}))
    setDeleteLoading(false)
    if (!res.ok) return toast.error(d.error || 'ลบไม่สำเร็จ')
    toast.success(`ลบ ${deleteTarget.name} แล้ว`)
    setDeleteTarget(null)
    setExpandedCustomer(null)
    fetchData()
  }

  async function removePricing(userId: string) {
    await fetch('/api/admin/customer-pricing', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId }),
    })
    toast.success('ลบราคาพิเศษแล้ว')
    fetchData()
  }

  function openBill(userId = '') {
    setBillForm({ userId, items: [newBillItem()], date: todayTH(), location: 'donmueang', total: '', note: 'ไก่ที่ร้านเหลือ' })
  }

  /** The per-piece price this customer pays today: their active special price, else the shop's. */
  function priceFor(userId: string): number {
    const p = pricingMap[userId]
    const active = p && (!p.expires_at || new Date(p.expires_at) > new Date())
    return active ? p.price_per_piece : shop.price_per_piece
  }

  function patchBillItem(idx: number, patch: Partial<OrderItem>) {
    setBillForm(f => f ? { ...f, items: f.items.map((it, i) => i === idx ? { ...it, ...patch } : it) } : f)
  }

  async function submitBill() {
    if (!billForm) return
    if (!billForm.userId) return toast.error('กรุณาเลือกลูกค้า')
    setBillLoading(true)
    const res = await fetch('/api/admin/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: billForm.userId,
        items: billForm.items,
        pickup_date: billForm.date,
        pickup_location: billForm.location,
        total_amount: billForm.total.trim() === '' ? null : Number(billForm.total),
        note: billForm.note,
      }),
    })
    const d = await res.json().catch(() => ({}))
    setBillLoading(false)
    if (!res.ok) return toast.error(d.error || 'เปิดบิลไม่สำเร็จ')
    setOrders(prev => [d as Order, ...prev])
    setBillForm(null)
    toast.success(`เปิดบิล #${String(d.id).slice(0, 6).toUpperCase()} แล้ว — แจ้งลูกค้าให้จ่ายแล้วค่ะ`)
  }

  useEffect(() => { fetchData() }, [])

  // Tapping a chat notification lands on /admin/dashboard?tab=chat
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('tab') === 'chat') setTab('chat')
  }, [])

  async function updateStatus(id: string, status: OrderStatus) {
    const res = await fetch('/api/admin/orders', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, status }),
    })
    if (res.ok) {
      setOrders(prev => prev.map(o => o.id === id ? { ...o, status } : o))
      toast.success(`อัพเดทสถานะ → ${ORDER_STATUS_LABEL[status]}`)
    }
  }

  async function toggleAccepting() {
    const next = !accepting
    const res = await fetch('/api/admin/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_accepting_orders: next }),
    })
    if (res.ok) {
      setAccepting(next)
      toast.success(next ? 'เปิดรับออเดอร์แล้ว' : 'ปิดรับออเดอร์แล้ว')
    }
  }

  async function logout() {
    const supabase = createClient()
    await supabase.auth.signOut()
    router.push('/login')
    router.refresh()
  }

  const filtered = filter === 'all' ? orders : orders.filter(o => o.status === filter)
  const counts = orders.reduce((acc, o) => ({ ...acc, [o.status]: (acc[o.status] ?? 0) + 1 }), {} as Record<string, number>)
  const customers = buildCustomers(orders, profiles)

  return (
    <main className="min-h-screen pb-8" style={{ background: '#f2dada' }}>
      {/* Top Bar */}
      <div className="sticky top-0 z-10 px-4 py-3 flex items-center justify-between" style={{ background: '#4a2728' }}>
        <div className="flex items-center gap-2">
          <img src="/logo.png" alt="GAI SEED VU" className="w-8 h-8 object-contain rounded" />
          <span className="font-black text-base" style={{ color: '#f2dada' }}>Admin</span>
        </div>
        <div className="flex items-center gap-3">
          <button onClick={fetchData} className="p-1.5 rounded-lg" style={{ color: '#f2dada' }}>
            <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
          </button>
          <button onClick={logout} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold" style={{ color: '#f2dada' }}>
            <LogOut size={16} />
            ออกจากระบบ
          </button>
        </div>
      </div>

      <div className="px-4 pt-4 space-y-4 max-w-2xl mx-auto">

        {/* Accept Orders Toggle */}
        <div className="rounded-2xl p-4 flex items-center justify-between border-2" style={{ background: 'white', borderColor: '#e8c4c4' }}>
          <div>
            <p className="font-bold" style={{ color: '#4a2728' }}>รับออเดอร์</p>
            <p className="text-xs" style={{ color: '#7a4a4b' }}>{accepting ? 'เปิดรับอยู่' : 'ปิดรับชั่วคราว'}</p>
          </div>
          <button onClick={toggleAccepting}>
            {accepting
              ? <ToggleRight size={40} style={{ color: '#4a2728' }} />
              : <ToggleLeft size={40} style={{ color: '#e8c4c4' }} />}
          </button>
        </div>

        <InstallPrompt variant="banner" />
        <PushToggle description="รับแจ้งเตือนเด้งขึ้นมือถือทันทีที่มีออเดอร์ใหม่หรือสมาชิกใหม่" />

        {/* Tab switcher */}
        <div className="grid grid-cols-5 gap-0.5 rounded-2xl p-1 border-2" style={{ background: 'white', borderColor: '#e8c4c4' }}>
          {([
            { key: 'orders', label: 'ออเดอร์', icon: <ClipboardList size={15} /> },
            { key: 'summary', label: 'สรุป', icon: <ChefHat size={15} /> },
            { key: 'customers', label: 'ลูกค้า', icon: <Users size={15} /> },
            { key: 'calendar', label: 'วันหยุด', icon: <CalendarOff size={15} /> },
            { key: 'chat', label: 'แชท', icon: <MessageCircle size={15} /> },
          ] as const).map(({ key, label, icon }) => (
            <button key={key} onClick={() => setTab(key)}
              className="flex items-center justify-center gap-1 rounded-xl py-2 font-bold text-[11px] transition-all"
              style={{
                background: tab === key ? '#4a2728' : 'transparent',
                color: tab === key ? '#f2dada' : '#4a2728',
              }}>
              <span className="relative shrink-0">
                {icon}
                {key === 'chat' && chatUnread > 0 && (
                  <span className="absolute -top-1.5 -right-2 min-w-[15px] h-[15px] px-1 rounded-full text-[9px] font-bold flex items-center justify-center"
                    style={{ background: '#c0392b', color: 'white' }}>
                    {chatUnread > 9 ? '9+' : chatUnread}
                  </span>
                )}
              </span>
              {label}
            </button>
          ))}
        </div>

        {/* ORDERS TAB */}
        {tab === 'orders' && <>
          <button onClick={() => openBill()}
            className="w-full flex items-center justify-center gap-1.5 rounded-2xl py-2.5 text-sm font-bold border-2"
            style={{ background: 'white', borderColor: '#4a2728', color: '#4a2728' }}>
            <Receipt size={16} /> เปิดบิลให้ลูกค้า (ของที่ร้านเหลือ)
          </button>

          {/* Stats */}
          <div className="grid grid-cols-4 gap-2">
            {(['pending', 'confirmed', 'ready', 'completed'] as OrderStatus[]).map(s => {
              const c = STATUS_COLORS[s]
              const active = filter === s
              return (
                <div key={s}
                  className="rounded-xl p-2 text-center border-2 cursor-pointer transition-all"
                  style={{
                    background: active ? c.bg : 'white',
                    borderColor: active ? c.text : '#e8c4c4',
                    color: active ? c.text : '#4a2728',
                  }}
                  onClick={() => setFilter(active ? 'all' : s)}>
                  <div className="text-xl font-black">{counts[s] ?? 0}</div>
                  <div className="text-xs font-semibold">{ORDER_STATUS_LABEL[s]}</div>
                </div>
              )
            })}
          </div>

          {(() => {
            const src = filter === 'all' ? orders : orders.filter(o => o.status === filter)
            const active = src
              .filter(o => !['completed', 'cancelled'].includes(o.status))
              .sort((a, b) => a.pickup_date.localeCompare(b.pickup_date))
            const done = src
              .filter(o => ['completed', 'cancelled'].includes(o.status))
              .sort((a, b) => b.pickup_date.localeCompare(a.pickup_date))

            const duplicates = findDuplicates(orders)

            function OrderCard({ order }: { order: Order }) {
              const colors = STATUS_COLORS[order.status]
              const nextStatus = STATUS_FLOW[STATUS_FLOW.indexOf(order.status) + 1]
              const orderItems = getOrderItems(order)
              const dup = duplicates.get(order.id)
              const dupGap = dup && (
                dup.gapMs < 60_000 ? `${Math.round(dup.gapMs / 1000)} วินาที`
                  : dup.gapMs < 3_600_000 ? `${Math.round(dup.gapMs / 60_000)} นาที`
                    : dup.gapMs < 86_400_000 ? `${Math.round(dup.gapMs / 3_600_000)} ชั่วโมง`
                      : `${Math.round(dup.gapMs / 86_400_000)} วัน`
              )

              return (
                <div className="rounded-2xl border-2 overflow-hidden" style={{ background: 'white', borderColor: colors.bg === '#e2e3e5' ? '#e8c4c4' : colors.bg }}>
                  {/* Header */}
                  <div className="px-4 pt-3 pb-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-1 min-w-0">
                      <span className="text-sm font-black shrink-0" style={{ color: '#4a2728' }}>
                        #{order.id.slice(0, 6).toUpperCase()}
                      </span>
                      <span className="font-bold text-sm truncate" style={{ color: '#4a2728' }}>
                        {order.customer_name}
                      </span>
                    </div>
                    <span className="text-xs font-bold rounded-full px-2 py-0.5 shrink-0"
                      style={{ background: colors.bg, color: colors.text }}>
                      {ORDER_STATUS_LABEL[order.status]}
                    </span>
                  </div>

                  {dup && (
                    <div className="px-4 py-1.5 text-xs font-bold flex items-center gap-1.5"
                      style={{ background: '#fff3cd', color: '#8a6100' }}>
                      ⚠️ อาจซ้ำกับ #{dup.siblingId.slice(0, 6).toUpperCase()} — สั่งห่างกัน {dupGap}
                    </div>
                  )}

                  {/* Details */}
                  <div className="px-4 pb-3 space-y-1.5 text-xs" style={{ color: '#4a2728' }}>
                    <div style={{ color: '#a08585' }}>
                      🕐 สั่งเมื่อ {formatOrderedAt(order.created_at)}
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-black text-base">×{order.quantity}</span>
                      <span className="font-bold">{order.total_amount.toLocaleString()} บาท</span>
                      <span className="ml-auto font-bold" style={{ color: '#1a5eb8' }}>
                        📅 {new Date(order.pickup_date).toLocaleDateString('th-TH', { month: 'short', day: 'numeric' })}
                        {order.pickup_time ? ` · ${order.pickup_time}` : ''}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {order.delivery_type === 'grab'
                        ? <Truck size={12} style={{ color: '#7a4a4b' }} />
                        : <MapPin size={12} style={{ color: '#7a4a4b' }} />}
                      <span style={{ color: '#7a4a4b' }}>
                        {order.delivery_type === 'grab'
                          ? order.delivery_address || 'Grab'
                          : PICKUP_LOCATIONS[order.pickup_location!]}
                      </span>
                    </div>

                    {order.delivery_type === 'grab' && order.recipient_name && (
                      <div style={{ color: '#7a4a4b' }}>
                        👤 {order.recipient_name}{order.recipient_phone ? ` · ${order.recipient_phone}` : ''}{order.recipient_line_id ? ` · LINE: ${order.recipient_line_id}` : ''}
                      </div>
                    )}

                    <div className="space-y-0.5">
                      {orderItems.map((it, i) => (
                        <div key={i} className="flex justify-between">
                          <span style={{ color: '#7a4a4b' }}>🧂 {itemLabel(it)}</span>
                          {orderItems.length > 1 && <span className="font-semibold" style={{ color: '#4a2728' }}>×{it.quantity}</span>}
                        </div>
                      ))}
                    </div>
                    <div className="flex items-center justify-between">
                      {order.user_id ? (
                        <button
                          onClick={() => chatWith(order.user_id!, `เรื่องออเดอร์ #${order.id.slice(0, 6).toUpperCase()} ค่ะ `)}
                          className="flex items-center gap-1 font-bold"
                          style={{ color: '#1a5eb8' }}>
                          <MessageCircle size={12} /> ทักลูกค้า
                        </button>
                      ) : <span />}
                      <a href={`tel:${order.phone}`} className="font-bold underline" style={{ color: '#4a2728' }}>
                        {order.phone}
                      </a>
                    </div>

                    {order.note && (
                      <p style={{ color: '#7a4a4b' }}>📝 {order.note}</p>
                    )}

                    <div className="flex items-center justify-between pt-0.5">
                      {order.payment_slip_url ? (
                        <a href={`/api/orders/${order.id}/slip`} target="_blank" rel="noopener noreferrer"
                          className="flex items-center gap-1 font-semibold" style={{ color: '#1a7a3c' }}>
                          <ExternalLink size={12} /> ดูสลิป
                        </a>
                      ) : (
                        <span style={{ color: '#b09090' }}>⏳ ยังไม่แนบสลิป</span>
                      )}

                      <div className="flex gap-2">
                        {nextStatus && (
                          <button onClick={() => updateStatus(order.id, nextStatus)}
                            className="rounded-lg px-3 py-1.5 text-xs font-bold"
                            style={{ background: '#4a2728', color: '#f2dada' }}>
                            → {ORDER_STATUS_LABEL[nextStatus]}
                          </button>
                        )}
                        {!['cancelled', 'completed'].includes(order.status) && (
                          <button onClick={() => updateStatus(order.id, 'cancelled')}
                            className="rounded-lg px-2 py-1.5 text-xs font-bold"
                            style={{ background: '#f8d7da', color: '#721c24' }}>
                            ✕
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )
            }

            return (
              <div className="space-y-3">
                {active.length === 0 && filter === 'all' && (
                  <div className="text-center py-10 text-sm" style={{ color: '#7a4a4b' }}>ไม่มีออเดอร์ที่รอดำเนินการ</div>
                )}
                {active.map(o => <OrderCard key={o.id} order={o} />)}

                {done.length > 0 && (
                  <>
                    <button
                      onClick={() => setExpandedId(expandedId === 'done' ? null : 'done')}
                      className="w-full flex items-center justify-between px-3 py-2 rounded-xl border-2 text-sm font-bold"
                      style={{ background: '#f5f5f5', borderColor: '#e8c4c4', color: '#7a4a4b' }}>
                      <span>เสร็จสิ้น / ยกเลิก ({done.length} รายการ)</span>
                      <span>{expandedId === 'done' ? '▲' : '▼'}</span>
                    </button>
                    {expandedId === 'done' && done.map(o => <OrderCard key={o.id} order={o} />)}
                  </>
                )}
              </div>
            )
          })()}
        </>}

        {/* SUMMARY TAB */}
        {tab === 'summary' && (() => {
          const workOrders = orders.filter(o => o.status === 'pending' || o.status === 'confirmed' || o.status === 'ready')
          const soldOrders = orders.filter(o => o.status !== 'cancelled' && o.status !== 'pending')

          // Lifetime recipe breakdown (completed + confirmed + ready)
          const allCombos = new Map<string, number>()
          for (const o of soldOrders) {
            for (const it of getOrderItems(o)) {
              const label = itemLabel(it)
              allCombos.set(label, (allCombos.get(label) ?? 0) + it.quantity)
            }
          }
          const allTotalPieces = soldOrders.reduce((s, o) => s + o.quantity, 0)
          const allTotalRevenue = soldOrders.reduce((s, o) => s + o.total_amount, 0)

          // Group active by pickup_date
          const byDate = new Map<string, Order[]>()
          for (const o of workOrders) {
            const d = o.pickup_date.slice(0, 10)
            if (!byDate.has(d)) byDate.set(d, [])
            byDate.get(d)!.push(o)
          }
          const sortedDates = Array.from(byDate.keys()).sort()

          return (
            <div className="space-y-4">

              {/* Lifetime overview */}
              <div className="rounded-2xl border-2 overflow-hidden" style={{ background: 'white', borderColor: '#e8c4c4' }}>
                <div className="px-4 py-3 space-y-1" style={{ background: '#4a2728' }}>
                  <p className="text-xs font-semibold" style={{ color: '#f2dada80' }}>ภาพรวมทั้งหมด · ยืนยันแล้ว + เสร็จสิ้น</p>
                  <p className="text-3xl font-black" style={{ color: '#f2dada' }}>{allTotalPieces} ชิ้น</p>
                  <p className="text-sm font-bold" style={{ color: '#f2dada99' }}>{allTotalRevenue.toLocaleString()} บาท</p>
                </div>
                {allCombos.size > 0 && (
                  <div className="px-4 py-3 space-y-3">
                    <p className="text-xs font-bold" style={{ color: '#7a4a4b' }}>🧂 แยกตามสูตร</p>
                    {Array.from(allCombos.entries())
                      .sort((a, b) => b[1] - a[1])
                      .map(([label, count]) => {
                        const pct = Math.round((count / allTotalPieces) * 100)
                        return (
                          <div key={label} className="space-y-1">
                            <div className="flex items-center justify-between">
                              <span className="text-sm font-semibold" style={{ color: '#4a2728' }}>{label}</span>
                              <span className="text-sm font-black" style={{ color: '#4a2728' }}>{count} ชิ้น · {pct}%</span>
                            </div>
                            <div className="rounded-full h-2.5 overflow-hidden" style={{ background: '#f0e0e0' }}>
                              <div className="h-full rounded-full" style={{ width: `${pct}%`, background: '#4a2728' }} />
                            </div>
                          </div>
                        )
                      })}
                  </div>
                )}
                {allCombos.size === 0 && (
                  <p className="px-4 py-3 text-sm text-center" style={{ color: '#b09090' }}>ยังไม่มีออเดอร์</p>
                )}
              </div>

              {/* Active orders header */}
              {workOrders.length > 0 && (() => {
                const pendingTotal = workOrders.filter(o => o.status === 'pending').reduce((s, o) => s + o.quantity, 0)
                return (
                  <div className="rounded-2xl p-4 border-2 flex items-center justify-between"
                    style={{ background: '#d6e8ff', borderColor: '#a8caff' }}>
                    <div>
                      <span className="font-bold text-base" style={{ color: '#1a5eb8' }}>ต้องทำทั้งหมด</span>
                      {pendingTotal > 0 && (
                        <p className="text-xs font-semibold" style={{ color: '#c0392b' }}>รอยืนยัน {pendingTotal} ชิ้น</p>
                      )}
                    </div>
                    <span className="text-3xl font-black" style={{ color: '#1a5eb8' }}>
                      {workOrders.reduce((s, o) => s + o.quantity, 0)} ชิ้น
                    </span>
                  </div>
                )
              })()}

              {sortedDates.map(date => {
                const dayOrders = byDate.get(date)!
                const totalPieces = dayOrders.reduce((s, o) => s + o.quantity, 0)
                const pendingPieces = dayOrders.filter(o => o.status === 'pending').reduce((s, o) => s + o.quantity, 0)

                // Build combinations (supports multi-item orders)
                const combos = new Map<string, { label: string; count: number }>()
                for (const o of dayOrders) {
                  for (const it of getOrderItems(o)) {
                    const label = itemLabel(it)
                    if (!combos.has(label)) combos.set(label, { label, count: 0 })
                    combos.get(label)!.count += it.quantity
                  }
                }

                // By location
                const byLocation = new Map<string, number>()
                for (const o of dayOrders) {
                  const loc = o.delivery_type === 'grab'
                    ? '🛵 Grab'
                    : PICKUP_LOCATIONS[o.pickup_location!] ?? 'นัดรับ'
                  byLocation.set(loc, (byLocation.get(loc) ?? 0) + o.quantity)
                }

                return (
                  <div key={date} className="rounded-2xl border-2 overflow-hidden"
                    style={{ background: 'white', borderColor: '#e8c4c4' }}>
                    {/* Date header */}
                    <div className="px-4 py-3 flex items-center justify-between"
                      style={{ background: '#d6e8ff' }}>
                      <span className="font-black text-base" style={{ color: '#1a5eb8' }}>
                        📅 {new Date(date + 'T00:00:00').toLocaleDateString('th-TH', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' })}
                      </span>
                      <span className="text-right">
                        <span className="text-2xl font-black block" style={{ color: '#1a5eb8' }}>
                          {totalPieces} ชิ้น
                        </span>
                        {pendingPieces > 0 && (
                          <span className="text-xs font-bold block" style={{ color: '#c0392b' }}>
                            รอยืนยัน {pendingPieces} ชิ้น
                          </span>
                        )}
                      </span>
                    </div>

                    <div className="px-4 py-3 space-y-3">
                      {/* Seasoning breakdown */}
                      <div>
                        <p className="text-xs font-bold mb-2" style={{ color: '#7a4a4b' }}>🧂 แยกตามสูตร</p>
                        <div className="space-y-1.5">
                          {Array.from(combos.values()).map(({ label, count }) => (
                            <div key={label} className="flex items-center justify-between rounded-xl px-3 py-2"
                              style={{ background: '#f9f0f0' }}>
                              <span className="text-sm font-medium" style={{ color: '#4a2728' }}>{label}</span>
                              <span className="text-lg font-black" style={{ color: '#4a2728' }}>{count} ชิ้น</span>
                            </div>
                          ))}
                        </div>
                      </div>

                      {/* By location */}
                      <div>
                        <p className="text-xs font-bold mb-2" style={{ color: '#7a4a4b' }}>📍 แยกตามจุดรับ</p>
                        <div className="space-y-1.5">
                          {Array.from(byLocation.entries()).map(([loc, count]) => (
                            <div key={loc} className="flex items-center justify-between rounded-xl px-3 py-2"
                              style={{ background: '#f9f0f0' }}>
                              <span className="text-sm font-medium" style={{ color: '#4a2728' }}>{loc}</span>
                              <span className="text-lg font-black" style={{ color: '#4a2728' }}>{count} ชิ้น</span>
                            </div>
                          ))}
                        </div>
                      </div>

                      {/* Order list quick ref */}
                      <div>
                        <p className="text-xs font-bold mb-2" style={{ color: '#7a4a4b' }}>รายการ</p>
                        <div className="space-y-1">
                          {dayOrders.map(o => (
                            <div key={o.id} className="text-xs" style={{ color: '#4a2728' }}>
                              <div className="flex items-center gap-2">
                                <span className="font-black">×{o.quantity}</span>
                                <span className="font-semibold truncate flex-1">{o.customer_name}</span>
                                <span className="text-xs font-bold rounded-full px-2 py-0.5 shrink-0"
                                  style={{ background: STATUS_COLORS[o.status].bg, color: STATUS_COLORS[o.status].text }}>
                                  {ORDER_STATUS_LABEL[o.status]}
                                </span>
                              </div>
                              {getOrderItems(o).map((it, ii) => (
                                <p key={ii} className="ml-5" style={{ color: '#7a4a4b' }}>
                                  ×{it.quantity} {itemLabel(it)}
                                </p>
                              ))}
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )
        })()}

        {/* CUSTOMERS TAB */}
        {tab === 'customers' && (
          <div className="space-y-3">
            {/* Shop price + signup code */}
            <div className="rounded-2xl p-4 border-2 space-y-3" style={{ background: 'white', borderColor: '#e8c4c4' }}>
              <div>
                <p className="font-bold" style={{ color: '#4a2728' }}>ราคาขาย & โค้ดสมัคร</p>
                <p className="text-xs" style={{ color: '#7a4a4b' }}>
                  ลูกค้าที่สมัครพร้อมใส่โค้ด จะได้ราคาโค้ดถาวรทันที · ลูกค้าที่ตั้งราคาพิเศษไว้แล้วจะไม่ถูกเปลี่ยน
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <p className="text-xs mb-1" style={{ color: '#7a4a4b' }}>ราคาปกติ (บาท/ชิ้น)</p>
                  <input type="number" inputMode="numeric" value={shopForm.price_per_piece}
                    onChange={e => setShopForm(f => ({ ...f, price_per_piece: e.target.value }))}
                    className="w-full rounded-lg px-3 py-2 border-2 text-sm font-bold"
                    style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                </div>
                <div>
                  <p className="text-xs mb-1" style={{ color: '#7a4a4b' }}>ราคาเมื่อใช้โค้ด (บาท/ชิ้น)</p>
                  <input type="number" inputMode="numeric" value={shopForm.signup_code_price}
                    onChange={e => setShopForm(f => ({ ...f, signup_code_price: e.target.value }))}
                    className="w-full rounded-lg px-3 py-2 border-2 text-sm font-bold"
                    style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                </div>
              </div>
              <div>
                <p className="text-xs mb-1" style={{ color: '#7a4a4b' }}>โค้ดสมัคร (ว่าง = ปิดใช้โค้ด)</p>
                <input type="text" value={shopForm.signup_code}
                  onChange={e => setShopForm(f => ({ ...f, signup_code: e.target.value.toUpperCase() }))}
                  placeholder="เช่น GAISEED60" autoCapitalize="characters"
                  className="w-full rounded-lg px-3 py-2 border-2 text-sm font-bold tracking-wide"
                  style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
              </div>
              <button onClick={saveShop}
                disabled={shopLoading || (
                  shopForm.price_per_piece === String(shop.price_per_piece)
                  && shopForm.signup_code === shop.signup_code
                  && shopForm.signup_code_price === String(shop.signup_code_price)
                )}
                className="w-full rounded-lg py-2 text-xs font-bold disabled:opacity-50"
                style={{ background: '#4a2728', color: '#f2dada' }}>
                {shopLoading ? 'กำลังบันทึก...' : 'บันทึก'}
              </button>
            </div>

            {customers.length === 0 && (
              <div className="text-center py-10 text-sm" style={{ color: '#7a4a4b' }}>ยังไม่มีลูกค้า</div>
            )}
            {customers.map(c => {
              const key = `${c.name}__${c.phone}`
              const expanded = expandedCustomer === key
              const pricing = c.userId ? pricingMap[c.userId] : null
              const isShowingForm = pricingForm?.userId === c.userId
              const pricingExpired = pricing?.expires_at ? new Date(pricing.expires_at) < new Date() : false
              const pricingActive = pricing && !pricingExpired

              return (
                <div key={key} className="rounded-2xl border-2 overflow-hidden" style={{ background: 'white', borderColor: pricingActive ? '#c0392b' : '#e8c4c4' }}>
                  <button className="w-full px-4 py-3 flex items-center justify-between gap-2 text-left"
                    onClick={() => setExpandedCustomer(expanded ? null : key)}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="font-bold text-sm truncate" style={{ color: '#4a2728' }}>{c.name}</p>
                        {pricingActive && (
                          <span className="text-xs font-bold px-1.5 py-0.5 rounded-full shrink-0"
                            style={{ background: '#ffd6d6', color: '#c0392b' }}>
                            ราคาพิเศษ {pricing!.price_per_piece}฿
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        {c.phone && c.phone !== '—' && (
                          <a href={`tel:${c.phone}`} className="text-xs underline" style={{ color: '#7a4a4b' }}
                            onClick={e => e.stopPropagation()}>
                            {c.phone}
                          </a>
                        )}
                        {c.email && (
                          <span className="text-xs" style={{ color: '#b09090' }}>{c.email}</span>
                        )}
                        {c.joinedAt && (
                          <span className="text-xs" style={{ color: '#b09090' }}>
                            · สมัคร {new Date(c.joinedAt).toLocaleDateString('th-TH', { month: 'short', day: 'numeric', year: '2-digit' })}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="text-right shrink-0 space-y-0.5">
                      <p className="text-sm font-black" style={{ color: '#4a2728' }}>{c.totalOrders} รอบ · {c.totalPieces} ชิ้น</p>
                      <p className="text-xs font-semibold" style={{ color: '#7a4a4b' }}>{c.totalSpent.toLocaleString()} บาท</p>
                    </div>
                  </button>

                  {expanded && (
                    <div className="border-t" style={{ borderColor: '#e8c4c4' }}>
                      {/* Special Pricing Section */}
                      {c.userId && (
                        <div className="px-4 py-3 border-b" style={{ borderColor: '#e8c4c4', background: '#fffdf5' }}>
                          <div className="flex items-center justify-between mb-2">
                            <p className="text-xs font-bold flex items-center gap-1" style={{ color: '#4a2728' }}>
                              <Tag size={12} /> ราคาพิเศษ
                            </p>
                            <div className="flex gap-2">
                              {pricingActive && (
                                <button onClick={() => removePricing(c.userId!)}
                                  className="text-xs font-semibold flex items-center gap-0.5"
                                  style={{ color: '#c0392b' }}>
                                  <X size={12} /> ลบ
                                </button>
                              )}
                              <button
                                onClick={() => setPricingForm(isShowingForm ? null : {
                                  userId: c.userId!,
                                  price: pricing?.price_per_piece?.toString() ?? '',
                                  expires_at: pricing?.expires_at ? pricing.expires_at.slice(0, 10) : '',
                                  note: pricing?.note ?? '',
                                })}
                                className="text-xs font-semibold"
                                style={{ color: '#1a5eb8' }}>
                                {isShowingForm ? 'ยกเลิก' : pricingActive ? 'แก้ไข' : '+ ตั้งราคา'}
                              </button>
                            </div>
                          </div>

                          {pricingActive && !isShowingForm && (
                            <div className="text-xs space-y-0.5" style={{ color: '#7a4a4b' }}>
                              <p>ราคา <b style={{ color: '#4a2728' }}>{pricing!.price_per_piece} บาท/ชิ้น</b>
                                {' '}(ปกติ {shop.price_per_piece} บาท)</p>
                              {pricing!.expires_at && (
                                <p>หมดอายุ {new Date(pricing!.expires_at).toLocaleDateString('th-TH', { year: 'numeric', month: 'short', day: 'numeric' })}</p>
                              )}
                              {!pricing!.expires_at && <p>ถาวร</p>}
                              {pricing!.note && <p>หมายเหตุ: {pricing!.note}</p>}
                            </div>
                          )}

                          {isShowingForm && (
                            <div className="space-y-2 mt-1">
                              <div className="flex gap-2">
                                <div className="flex-1">
                                  <p className="text-xs mb-1" style={{ color: '#7a4a4b' }}>ราคา (บาท/ชิ้น)</p>
                                  <input type="number" value={pricingForm!.price}
                                    onChange={e => setPricingForm(p => p ? { ...p, price: e.target.value } : null)}
                                    placeholder={String(shop.price_per_piece)}
                                    className="w-full rounded-lg px-3 py-2 border-2 text-sm font-bold"
                                    style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                                </div>
                                <div className="flex-1">
                                  <p className="text-xs mb-1" style={{ color: '#7a4a4b' }}>หมดอายุ (ว่าง = ถาวร)</p>
                                  <input type="date" value={pricingForm!.expires_at}
                                    onChange={e => setPricingForm(p => p ? { ...p, expires_at: e.target.value } : null)}
                                    className="w-full rounded-lg px-3 py-2 border-2 text-sm"
                                    style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                                </div>
                              </div>
                              <input type="text" value={pricingForm!.note}
                                onChange={e => setPricingForm(p => p ? { ...p, note: e.target.value } : null)}
                                placeholder="หมายเหตุ (ไม่บังคับ)"
                                className="w-full rounded-lg px-3 py-2 border-2 text-sm"
                                style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                              <button onClick={savePricing} disabled={pricingLoading || !pricingForm!.price}
                                className="w-full rounded-lg py-2 text-xs font-bold disabled:opacity-50"
                                style={{ background: '#4a2728', color: '#f2dada' }}>
                                {pricingLoading ? 'กำลังบันทึก...' : 'บันทึกราคาพิเศษ'}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Order history */}
                      {c.orders.map((order, i) => {
                        const colors = STATUS_COLORS[order.status]
                        const oi = getOrderItems(order)
                        return (
                          <div key={order.id} className={i > 0 ? 'border-t' : ''} style={{ borderColor: '#f0dada' }}>
                            <div className="px-4 py-3 flex items-center justify-between gap-2">
                              <div className="flex-1 min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="text-xs font-black" style={{ color: '#4a2728' }}>
                                    #{order.id.slice(0, 6).toUpperCase()}
                                  </span>
                                  <span className="text-xs font-bold rounded-full px-2 py-0.5"
                                    style={{ background: colors.bg, color: colors.text }}>
                                    {ORDER_STATUS_LABEL[order.status]}
                                  </span>
                                </div>
                                <p className="text-xs mt-0.5" style={{ color: '#7a4a4b' }}>
                                  {new Date(order.pickup_date + 'T00:00:00').toLocaleDateString('th-TH', { month: 'short', day: 'numeric' })}
                                  {' · '}{order.delivery_type === 'grab' ? 'Grab' : 'นัดรับ'}
                                </p>
                                {oi.map((it, ii) => (
                                  <p key={ii} className="text-xs" style={{ color: '#7a4a4b' }}>
                                    ×{it.quantity} {itemLabel(it)}
                                  </p>
                                ))}
                              </div>
                              <div className="text-right shrink-0">
                                <p className="text-sm font-black" style={{ color: '#4a2728' }}>×{order.quantity}</p>
                                <p className="text-xs" style={{ color: '#7a4a4b' }}>{order.total_amount.toLocaleString()} บาท</p>
                              </div>
                            </div>
                          </div>
                        )
                      })}

                      {c.userId && (
                        <div className="px-4 py-3 border-t space-y-2" style={{ borderColor: '#e8c4c4' }}>
                          <button onClick={() => chatWith(c.userId!)}
                            className="w-full flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold"
                            style={{ background: '#4a2728', color: '#f2dada' }}>
                            <MessageCircle size={14} /> ทักแชทลูกค้า
                          </button>
                          <button onClick={() => openBill(c.userId!)}
                            className="w-full flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold border-2"
                            style={{ borderColor: '#4a2728', color: '#4a2728', background: 'white' }}>
                            <Receipt size={14} /> เปิดบิลให้ลูกค้า
                          </button>
                          <button onClick={() => setDeleteTarget(c)}
                            className="w-full flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold border-2"
                            style={{ borderColor: '#f0b4b4', color: '#c0392b', background: 'white' }}>
                            <Trash2 size={14} /> ลบลูกค้าออกจากระบบ
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {/* CALENDAR TAB */}
        {tab === 'calendar' && (
          <div className="space-y-4">
            {/* Add new blocked range */}
            <div className="rounded-2xl p-5 border-2" style={{ background: 'white', borderColor: '#e8c4c4' }}>
              <h3 className="font-bold text-base mb-3 flex items-center gap-2" style={{ color: '#4a2728' }}>
                <CalendarOff size={16} /> เพิ่มช่วงวันที่ไม่สะดวก
              </h3>
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <p className="text-xs mb-1 font-semibold" style={{ color: '#7a4a4b' }}>ตั้งแต่วันที่</p>
                    <input type="date" value={newBlock.start_date}
                      onChange={e => setNewBlock(p => ({ ...p, start_date: e.target.value, end_date: p.end_date || e.target.value }))}
                      className="w-full rounded-xl px-3 py-2.5 border-2 text-sm font-medium"
                      style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                  </div>
                  <div>
                    <p className="text-xs mb-1 font-semibold" style={{ color: '#7a4a4b' }}>ถึงวันที่</p>
                    <input type="date" value={newBlock.end_date}
                      min={newBlock.start_date}
                      onChange={e => setNewBlock(p => ({ ...p, end_date: e.target.value }))}
                      className="w-full rounded-xl px-3 py-2.5 border-2 text-sm font-medium"
                      style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                  </div>
                </div>
                <input type="text" value={newBlock.note}
                  onChange={e => setNewBlock(p => ({ ...p, note: e.target.value }))}
                  placeholder="หมายเหตุ เช่น วันหยุดสงกรานต์ (ไม่บังคับ)"
                  className="w-full rounded-xl px-3 py-2.5 border-2 text-sm"
                  style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                <button onClick={addBlockedDate} disabled={blockLoading || !newBlock.start_date}
                  className="w-full rounded-xl py-2.5 text-sm font-bold disabled:opacity-50"
                  style={{ background: '#4a2728', color: '#f2dada' }}>
                  {blockLoading ? 'กำลังบันทึก...' : '+ เพิ่มวันหยุด'}
                </button>
              </div>
            </div>

            {/* List */}
            <div className="rounded-2xl border-2 overflow-hidden" style={{ background: 'white', borderColor: '#e8c4c4' }}>
              {blockedDates.length === 0 ? (
                <p className="text-center py-8 text-sm" style={{ color: '#7a4a4b' }}>ยังไม่มีวันที่ปิดรับออเดอร์</p>
              ) : blockedDates.map((b, i) => {
                const isEditing = editBlock?.id === b.id
                const isSame = b.start_date === b.end_date
                const fmt = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: '2-digit' })
                return (
                  <div key={b.id} className={`${i > 0 ? 'border-t' : ''}`} style={{ borderColor: '#e8c4c4' }}>
                    {!isEditing ? (
                      <div className="px-4 py-3 flex items-center justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-sm font-bold" style={{ color: '#4a2728' }}>
                            {isSame ? fmt(b.start_date) : `${fmt(b.start_date)} – ${fmt(b.end_date)}`}
                          </p>
                          {b.note && <p className="text-xs mt-0.5" style={{ color: '#7a4a4b' }}>{b.note}</p>}
                        </div>
                        <div className="flex gap-2 shrink-0">
                          <button onClick={() => setEditBlock({ id: b.id, start_date: b.start_date, end_date: b.end_date, note: b.note ?? '' })}
                            className="text-xs font-semibold px-2 py-1 rounded-lg"
                            style={{ color: '#1a5eb8', background: '#eef2ff' }}>
                            แก้ไข
                          </button>
                          <button onClick={() => removeBlockedDate(b.id)}
                            className="p-1.5 rounded-lg" style={{ color: '#c0392b' }}>
                            <X size={16} />
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="px-4 py-3 space-y-2" style={{ background: '#fffdf5' }}>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <p className="text-xs mb-1 font-semibold" style={{ color: '#7a4a4b' }}>ตั้งแต่วันที่</p>
                            <input type="date" value={editBlock.start_date}
                              onChange={e => setEditBlock(p => p ? { ...p, start_date: e.target.value } : null)}
                              className="w-full rounded-lg px-2 py-2 border-2 text-sm"
                              style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                          </div>
                          <div>
                            <p className="text-xs mb-1 font-semibold" style={{ color: '#7a4a4b' }}>ถึงวันที่</p>
                            <input type="date" value={editBlock.end_date}
                              min={editBlock.start_date}
                              onChange={e => setEditBlock(p => p ? { ...p, end_date: e.target.value } : null)}
                              className="w-full rounded-lg px-2 py-2 border-2 text-sm"
                              style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                          </div>
                        </div>
                        <input type="text" value={editBlock.note}
                          onChange={e => setEditBlock(p => p ? { ...p, note: e.target.value } : null)}
                          placeholder="หมายเหตุ (ไม่บังคับ)"
                          className="w-full rounded-lg px-2 py-2 border-2 text-sm"
                          style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                        <div className="flex gap-2">
                          <button onClick={saveEditBlock} disabled={blockLoading}
                            className="flex-1 rounded-lg py-2 text-xs font-bold disabled:opacity-50"
                            style={{ background: '#4a2728', color: '#f2dada' }}>
                            {blockLoading ? 'กำลังบันทึก...' : 'บันทึก'}
                          </button>
                          <button onClick={() => setEditBlock(null)}
                            className="px-3 rounded-lg py-2 text-xs font-bold"
                            style={{ background: '#e8c4c4', color: '#4a2728' }}>
                            ยกเลิก
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* CHAT TAB */}
        {tab === 'chat' && (
          <AdminChat
            customers={chatCustomers}
            target={chatTarget}
            onTargetHandled={clearChatTarget}
            onUnreadChange={setChatUnread}
          />
        )}

      </div>

      {/* Delete customer confirmation */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center px-4" style={{ background: 'rgba(74, 39, 40, 0.5)' }}
          onClick={() => !deleteLoading && setDeleteTarget(null)}>
          <div className="w-full max-w-sm rounded-2xl p-5 space-y-4" style={{ background: 'white' }}
            role="alertdialog" aria-modal="true" aria-labelledby="delete-title"
            onClick={e => e.stopPropagation()}>
            <div className="flex items-start gap-3">
              <div className="rounded-full p-2 shrink-0" style={{ background: '#ffd6d6' }}>
                <AlertTriangle size={20} style={{ color: '#c0392b' }} />
              </div>
              <div className="min-w-0">
                <h3 id="delete-title" className="font-black text-base" style={{ color: '#4a2728' }}>ลบลูกค้าออกจากระบบ?</h3>
                <p className="text-sm font-bold truncate" style={{ color: '#4a2728' }}>{deleteTarget.name}</p>
                {deleteTarget.email && <p className="text-xs truncate" style={{ color: '#7a4a4b' }}>{deleteTarget.email}</p>}
              </div>
            </div>
            <ul className="text-xs space-y-1 rounded-xl p-3" style={{ background: '#fff5f5', color: '#7a4a4b' }}>
              <li>• บัญชี โปรไฟล์ และราคาพิเศษของลูกค้าจะถูกลบ <b style={{ color: '#c0392b' }}>กู้คืนไม่ได้</b></li>
              <li>• ลูกค้าจะเข้าสู่ระบบไม่ได้อีก (สมัครใหม่ได้)</li>
              {deleteTarget.totalOrders > 0 && (
                <li>• ประวัติออเดอร์ {deleteTarget.totalOrders} รายการยังเก็บไว้เป็นยอดขาย และจะแสดงเป็นลูกค้าทั่วไป</li>
              )}
            </ul>
            <div className="flex gap-2">
              <button onClick={() => setDeleteTarget(null)} disabled={deleteLoading}
                className="flex-1 rounded-xl py-2.5 text-sm font-bold border-2 disabled:opacity-50"
                style={{ borderColor: '#e8c4c4', color: '#4a2728', background: 'white' }}>
                ยกเลิก
              </button>
              <button onClick={deleteCustomer} disabled={deleteLoading}
                className="flex-1 rounded-xl py-2.5 text-sm font-bold disabled:opacity-50"
                style={{ background: '#c0392b', color: 'white' }}>
                {deleteLoading ? 'กำลังลบ...' : 'ลบเลย'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Open a bill on a customer's account */}
      {billForm && (() => {
        const unit = billForm.userId ? priceFor(billForm.userId) : shop.price_per_piece
        const computed = itemsTotal(billForm.items, unit)
        const qty = billForm.items.reduce((s, i) => s + i.quantity, 0)
        const chip = (on: boolean) => ({
          borderColor: on ? '#4a2728' : '#e8c4c4',
          background: on ? '#4a2728' : 'white',
          color: on ? '#f2dada' : '#4a2728',
        })
        return (
          <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:px-4" style={{ background: 'rgba(74, 39, 40, 0.5)' }}
            onClick={() => !billLoading && setBillForm(null)}>
            <div className="w-full max-w-md max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl p-5 space-y-4" style={{ background: 'white' }}
              role="dialog" aria-modal="true" aria-labelledby="bill-title"
              onClick={e => e.stopPropagation()}>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 id="bill-title" className="font-black text-base flex items-center gap-1.5" style={{ color: '#4a2728' }}>
                    <Receipt size={18} /> เปิดบิลให้ลูกค้า
                  </h3>
                  <p className="text-xs" style={{ color: '#7a4a4b' }}>ลูกค้าจะได้แจ้งเตือนให้สแกนจ่ายและแนบสลิป ไม่ต้องกดสั่งเอง</p>
                </div>
                <button onClick={() => setBillForm(null)} disabled={billLoading} style={{ color: '#b89a9b' }}><X size={18} /></button>
              </div>

              <div>
                <p className="text-xs font-bold mb-1" style={{ color: '#7a4a4b' }}>ลูกค้า</p>
                <select value={billForm.userId}
                  onChange={e => setBillForm(f => f ? { ...f, userId: e.target.value } : f)}
                  className="w-full rounded-lg px-3 py-2 border-2 text-sm font-bold"
                  style={{ borderColor: '#e8c4c4', color: '#4a2728', background: 'white' }}>
                  <option value="">— เลือกลูกค้า —</option>
                  {[...profiles]
                    .sort((a, b) => (a.display_name || '~').localeCompare(b.display_name || '~', 'th'))
                    .map(p => (
                      <option key={p.id} value={p.id}>
                        {p.display_name || '(ยังไม่ได้ตั้งชื่อ)'}{p.phone ? ` · ${p.phone}` : ''}{!p.display_name && p.email ? ` · ${p.email}` : ''}
                      </option>
                    ))}
                </select>
                {billForm.userId && !profiles.find(p => p.id === billForm.userId)?.has_push && !profiles.find(p => p.id === billForm.userId)?.has_telegram && (
                  <p className="text-xs mt-1" style={{ color: '#b8860b' }}>⚠️ ลูกค้าคนนี้ไม่ได้เปิดแจ้งเตือน — บอกเค้าให้เข้าไปจ่ายที่ “ออเดอร์ของฉัน” ด้วยนะ</p>
                )}
              </div>

              <div className="space-y-2">
                <p className="text-xs font-bold" style={{ color: '#7a4a4b' }}>รายการ ({unit} บาท/ชิ้น)</p>
                {billForm.items.map((it, idx) => (
                  <div key={idx} className="rounded-xl border-2 p-3 space-y-2" style={{ borderColor: '#e8c4c4', background: '#fffcfc' }}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <button type="button" onClick={() => patchBillItem(idx, { quantity: Math.max(1, it.quantity - 1) })} disabled={it.quantity <= 1}
                          className="w-7 h-7 rounded-full flex items-center justify-center disabled:opacity-40"
                          style={{ background: '#4a2728', color: '#f2dada' }}><Minus size={12} /></button>
                        <span className="text-base font-black w-6 text-center" style={{ color: '#4a2728' }}>{it.quantity}</span>
                        <button type="button" onClick={() => patchBillItem(idx, { quantity: it.quantity + 1 })}
                          className="w-7 h-7 rounded-full flex items-center justify-center"
                          style={{ background: '#4a2728', color: '#f2dada' }}><Plus size={12} /></button>
                        <span className="text-xs" style={{ color: '#7a4a4b' }}>ชิ้น</span>
                      </div>
                      {billForm.items.length > 1 && (
                        <button type="button" onClick={() => setBillForm(f => f ? { ...f, items: f.items.filter((_, i) => i !== idx) } : f)}
                          style={{ color: '#b89a9b' }}><X size={15} /></button>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {(['normal', 'none'] as const).map(l => (
                        <button key={`p-${l}`} type="button" onClick={() => patchBillItem(idx, { pepper_level: l })}
                          className="rounded-lg px-2 py-1 border-2 text-xs font-semibold" style={chip(it.pepper_level === l)}>
                          {PEPPER_LEVEL_LABEL[l]}
                        </button>
                      ))}
                      {(['normal', 'none'] as const).map(l => (
                        <button key={`s-${l}`} type="button" onClick={() => patchBillItem(idx, { salt_level: l })}
                          className="rounded-lg px-2 py-1 border-2 text-xs font-semibold" style={chip(it.salt_level === l)}>
                          {ITEM_SALT_LEVEL_LABEL[l]}
                        </button>
                      ))}
                      <button type="button" onClick={() => patchBillItem(idx, { sesame_oil: !it.sesame_oil })}
                        className="rounded-lg px-2 py-1 border-2 text-xs font-semibold" style={chip(it.sesame_oil)}>
                        น้ำมันงา
                      </button>
                      <button type="button" onClick={() => patchBillItem(idx, { half: !it.half })}
                        className="rounded-lg px-2 py-1 border-2 text-xs font-semibold" style={chip(it.half)}>
                        คนละครึ่ง 60/40
                      </button>
                    </div>
                  </div>
                ))}
                <button type="button" onClick={() => setBillForm(f => f ? { ...f, items: [...f.items, newBillItem()] } : f)}
                  className="text-xs font-bold" style={{ color: '#1a5eb8' }}>
                  + เพิ่มอีกสูตร
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <p className="text-xs font-bold mb-1" style={{ color: '#7a4a4b' }}>วันที่ให้ของ</p>
                  <input type="date" value={billForm.date}
                    onChange={e => setBillForm(f => f ? { ...f, date: e.target.value } : f)}
                    className="w-full rounded-lg px-3 py-2 border-2 text-sm"
                    style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
                </div>
                <div>
                  <p className="text-xs font-bold mb-1" style={{ color: '#7a4a4b' }}>จุดรับ</p>
                  <select value={billForm.location}
                    onChange={e => setBillForm(f => f ? { ...f, location: e.target.value as PickupLocation } : f)}
                    className="w-full rounded-lg px-2 py-2 border-2 text-sm"
                    style={{ borderColor: '#e8c4c4', color: '#4a2728', background: 'white' }}>
                    {(Object.keys(PICKUP_LOCATIONS) as PickupLocation[]).map(k => (
                      <option key={k} value={k}>{PICKUP_LOCATIONS[k].split(' — ')[0]}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <p className="text-xs font-bold mb-1" style={{ color: '#7a4a4b' }}>ยอดที่ให้ลูกค้าจ่าย (ว่าง = ตามราคาปกติ {computed.toLocaleString()} บาท)</p>
                <input type="number" inputMode="numeric" min={0} value={billForm.total}
                  onChange={e => setBillForm(f => f ? { ...f, total: e.target.value } : f)}
                  placeholder={String(computed)}
                  className="w-full rounded-lg px-3 py-2 border-2 text-sm font-bold"
                  style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />
              </div>

              <input type="text" value={billForm.note}
                onChange={e => setBillForm(f => f ? { ...f, note: e.target.value } : f)}
                placeholder="หมายเหตุถึงลูกค้า (ไม่บังคับ)"
                className="w-full rounded-lg px-3 py-2 border-2 text-sm"
                style={{ borderColor: '#e8c4c4', color: '#4a2728' }} />

              <button onClick={submitBill} disabled={billLoading || !billForm.userId}
                className="w-full rounded-xl py-3 text-sm font-bold disabled:opacity-50"
                style={{ background: '#4a2728', color: '#f2dada' }}>
                {billLoading ? 'กำลังเปิดบิล...'
                  : `เปิดบิล ${qty} ชิ้น · ${(billForm.total.trim() === '' ? computed : Number(billForm.total) || 0).toLocaleString()} บาท`}
              </button>
            </div>
          </div>
        )
      })()}
    </main>
  )
}
