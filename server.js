// ============================================================
// VanillaChart Discord Membership — Backend
// Stack: Fastify + Discord.js + TRC20 USDT + Firebase Admin
// Deploy: Railway
// ============================================================

import Fastify from 'fastify'
import cors from '@fastify/cors'
import { Client, GatewayIntentBits } from 'discord.js'
import admin from 'firebase-admin'
import axios from 'axios'
import crypto from 'crypto'
import cron from 'node-cron'

// ── ENV ──────────────────────────────────────────────────────
const {
  PORT = 3000,
  DISCORD_BOT_TOKEN,
  DISCORD_GUILD_ID,
  DISCORD_CLIENT_ID,
  DISCORD_CLIENT_SECRET,
  FIREBASE_SERVICE_ACCOUNT,
  FRONTEND_URL = '*',
  BACKEND_URL,
} = process.env

// ── FIREBASE ─────────────────────────────────────────────────
admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(FIREBASE_SERVICE_ACCOUNT))
})
const db = admin.firestore()

// ── DISCORD BOT ───────────────────────────────────────────────
let discord = null

async function initDiscordBot() {
  if (!DISCORD_BOT_TOKEN) {
    console.warn('⚠️  DISCORD_BOT_TOKEN non impostato — bot disabilitato')
    return
  }
  try {
    discord = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] })
    await discord.login(DISCORD_BOT_TOKEN)
    discord.once('ready', () => console.log(`Discord bot online: ${discord.user.tag}`))
  } catch (e) {
    console.error('❌ Discord bot login fallito:', e.message)
    discord = null
  }
}

async function assignRole(discordId, roleId) {
  if (!discord || !DISCORD_GUILD_ID) throw new Error('Bot non configurato')
  const guild = await discord.guilds.fetch(DISCORD_GUILD_ID)
  const member = await guild.members.fetch(discordId)
  await member.roles.add(roleId)
  console.log(`✓ Ruolo ${roleId} assegnato a ${discordId}`)
}

async function revokeRole(discordId, roleId) {
  if (!discord || !DISCORD_GUILD_ID) return
  try {
    const guild = await discord.guilds.fetch(DISCORD_GUILD_ID)
    const member = await guild.members.fetch(discordId)
    await member.roles.remove(roleId)
    console.log(`✓ Ruolo ${roleId} revocato a ${discordId}`)
  } catch (e) {
    console.error('revokeRole error:', e.message)
  }
}

// ── TRC20 BLOCKCHAIN MONITOR ──────────────────────────────────
// Usa Tronscan API pubblica — completamente gratuita, no API key
async function checkTRC20Payment(address, expectedAmount, paymentId, createdAt) {
  try {
    // Cerca transazioni USDT TRC20 ricevute all'indirizzo
    const url = `https://apilist.tronscanapi.com/api/token_trc20/transfers?limit=20&start=0&toAddress=${address}&contractAddress=TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`
    const res = await axios.get(url, { timeout: 10000 })
    const transfers = res.data?.token_transfers || []

    for (const tx of transfers) {
      const txTime = tx.block_ts
      const txAmount = parseFloat(tx.quant) / 1e6 // USDT ha 6 decimali

      // Controlla che la transazione sia dopo la creazione del pagamento
      if (txTime < createdAt) continue

      // Controlla l'importo (tolleranza ±0.02 per gestire fee)
      if (Math.abs(txAmount - expectedAmount) <= 0.02) {
        return { found: true, txHash: tx.transaction_id, amount: txAmount }
      }
    }
    return { found: false }
  } catch (e) {
    console.error('TRC20 check error:', e.message)
    return { found: false }
  }
}

// ── FASTIFY ───────────────────────────────────────────────────
const app = Fastify({ logger: true })

await app.register(cors, {
  origin: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  credentials: true
})

app.get('/health', async () => ({ status: 'ok', ts: Date.now() }))

// ── DISCORD OAUTH2 ────────────────────────────────────────────
// Step 1: redirect al login Discord
app.get('/auth/discord', async (req, reply) => {
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: `${BACKEND_URL}/auth/discord/callback`,
    response_type: 'code',
    scope: 'identify email',
  })
  reply.redirect(`https://discord.com/api/oauth2/authorize?${params}`)
})

// Step 2: callback Discord → ritorna token al frontend
app.get('/auth/discord/callback', async (req, reply) => {
  const { code } = req.query
  if (!code) return reply.redirect(`${FRONTEND_URL}?auth=error`)

  try {
    // Scambia code per access token
    const tokenRes = await axios.post('https://discord.com/api/oauth2/token',
      new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: `${BACKEND_URL}/auth/discord/callback`,
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    )

    const { access_token } = tokenRes.data

    // Recupera dati utente Discord
    const userRes = await axios.get('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${access_token}` }
    })

    const user = userRes.data

    // Crea token firmato semplice (base64 del payload)
    const payload = {
      discordId: user.id,
      discordUsername: user.username,
      discriminator: user.discriminator,
      email: user.email,
      avatar: user.avatar,
      exp: Date.now() + 24 * 60 * 60 * 1000 // 24h
    }
    const token = Buffer.from(JSON.stringify(payload)).toString('base64url')

    // Redirect al frontend con token
    reply.redirect(`${FRONTEND_URL}?auth=success&token=${token}`)
  } catch (e) {
    console.error('Discord OAuth error:', e.message)
    reply.redirect(`${FRONTEND_URL}?auth=error`)
  }
})

// Verifica token Discord (chiamato dal frontend)
app.get('/auth/me', async (req, reply) => {
  const auth = req.headers.authorization?.replace('Bearer ', '')
  if (!auth) return reply.code(401).send({ error: 'No token' })
  try {
    const payload = JSON.parse(Buffer.from(auth, 'base64url').toString())
    if (payload.exp < Date.now()) return reply.code(401).send({ error: 'Token scaduto' })
    return reply.send({ user: payload })
  } catch {
    return reply.code(401).send({ error: 'Token non valido' })
  }
})

// ── GET /api/config (configurazione pubblica) ─────────────────
app.get('/api/config', async (req, reply) => {
  const configDoc = await db.collection('config').doc('settings').get()
  const config = configDoc.exists ? configDoc.data() : {}
  return reply.send({
    walletAddress: config.walletAddress || null,
    network: config.network || 'TRC20',
    discordGuildId: DISCORD_GUILD_ID || null,
  })
})

// ── GET /api/plans ─────────────────────────────────────────────
app.get('/api/plans', async (req, reply) => {
  const snap = await db.collection('plans').where('active', '==', true).orderBy('sortOrder').get()
  const plans = snap.docs.map(d => ({ id: d.id, ...d.data() }))
  return reply.send({ plans })
})

// ── POST /api/create-payment ──────────────────────────────────
app.post('/api/create-payment', async (req, reply) => {
  const { planId, discordId, discordUsername, email } = req.body

  if (!planId || !discordId || !discordUsername) {
    return reply.code(400).send({ success: false, error: 'Campi mancanti' })
  }

  // Leggi piano
  const planDoc = await db.collection('plans').doc(planId).get()
  if (!planDoc.exists || !planDoc.data().active) {
    return reply.code(404).send({ success: false, error: 'Piano non trovato' })
  }
  const plan = planDoc.data()

  // Leggi configurazione wallet
  const configDoc = await db.collection('config').doc('settings').get()
  const config = configDoc.exists ? configDoc.data() : {}
  if (!config.walletAddress) {
    return reply.code(400).send({ success: false, error: 'Wallet non configurato. Contatta l\'admin.' })
  }

  // Genera importo unico: prezzo base + centesimi casuali (0.00 - 0.09)
  // Così ogni pagamento è distinguibile
  const uniqueOffset = (Math.floor(Math.random() * 10)) / 100
  const uniqueAmount = parseFloat((plan.price + uniqueOffset).toFixed(2))

  // Salva pagamento su Firestore
  const payRef = await db.collection('payments').add({
    planId,
    planName: plan.name,
    discordId,
    discordUsername,
    email: email || '',
    amount: uniqueAmount,
    currency: 'USDT',
    network: 'TRC20',
    walletAddress: config.walletAddress,
    discordRoleId: plan.discordRoleId || null,
    status: 'pending',
    days: plan.days,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    createdAtMs: Date.now(),
  })

  return reply.send({
    success: true,
    paymentId: payRef.id,
    amount: uniqueAmount,
    address: config.walletAddress,
    network: 'TRC20 (USDT)',
  })
})

// ── GET /api/payment-status/:id ───────────────────────────────
app.get('/api/payment-status/:id', async (req, reply) => {
  const doc = await db.collection('payments').doc(req.params.id).get()
  if (!doc.exists) return reply.code(404).send({ status: 'not_found' })
  return reply.send({ status: doc.data().status })
})

// ── ADMIN ENDPOINTS ───────────────────────────────────────────
// Middleware semplice: verifica token admin (Discord ID in lista admin)
async function verifyAdmin(req, reply) {
  const auth = req.headers.authorization?.replace('Bearer ', '')
  if (!auth) { reply.code(401).send({ error: 'Non autorizzato' }); return false }
  try {
    const payload = JSON.parse(Buffer.from(auth, 'base64url').toString())
    if (payload.exp < Date.now()) { reply.code(401).send({ error: 'Token scaduto' }); return false }
    const configDoc = await db.collection('config').doc('settings').get()
    const admins = configDoc.exists ? (configDoc.data().adminIds || []) : []
    if (!admins.includes(payload.discordId)) {
      reply.code(403).send({ error: 'Non sei admin' }); return false
    }
    return payload
  } catch {
    reply.code(401).send({ error: 'Token non valido' }); return false
  }
}

// Salva configurazione (wallet, adminIds, ecc.)
app.post('/api/admin/config', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  await db.collection('config').doc('settings').set(req.body, { merge: true })
  return reply.send({ success: true })
})

// Leggi configurazione admin completa
app.get('/api/admin/config', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const doc = await db.collection('config').doc('settings').get()
  return reply.send(doc.exists ? doc.data() : {})
})

// CRUD Piani
app.get('/api/admin/plans', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const snap = await db.collection('plans').orderBy('sortOrder').get()
  return reply.send({ plans: snap.docs.map(d => ({ id: d.id, ...d.data() })) })
})

app.post('/api/admin/plans', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const ref = await db.collection('plans').add({
    ...req.body,
    active: true,
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  })
  return reply.send({ success: true, id: ref.id })
})

app.put('/api/admin/plans/:id', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  await db.collection('plans').doc(req.params.id).update({
    ...req.body,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  })
  return reply.send({ success: true })
})

app.delete('/api/admin/plans/:id', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  await db.collection('plans').doc(req.params.id).delete()
  return reply.send({ success: true })
})

// Subscribers
app.get('/api/admin/subscribers', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const snap = await db.collection('subscribers').orderBy('createdAt', 'desc').get()
  return reply.send({ subscribers: snap.docs.map(d => ({ id: d.id, ...d.data() })) })
})

app.post('/api/admin/subscribers', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const { discordId, discordUsername, email, planId, days } = req.body
  const planDoc = await db.collection('plans').doc(planId).get()
  const plan = planDoc.exists ? planDoc.data() : {}
  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + (days || plan.days || 30))
  const ref = await db.collection('subscribers').add({
    discordId, discordUsername, email: email || '',
    planId, planName: plan.name || '',
    status: 'active',
    expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    manual: true
  })
  if (discordId && plan.discordRoleId) {
    try { await assignRole(discordId, plan.discordRoleId) } catch (e) { console.error(e.message) }
  }
  return reply.send({ success: true, id: ref.id })
})

app.post('/api/admin/subscribers/:id/revoke', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const doc = await db.collection('subscribers').doc(req.params.id).get()
  if (!doc.exists) return reply.code(404).send({ error: 'Non trovato' })
  const sub = doc.data()
  const planDoc = await db.collection('plans').doc(sub.planId).get()
  if (planDoc.exists && planDoc.data().discordRoleId && sub.discordId) {
    try { await revokeRole(sub.discordId, planDoc.data().discordRoleId) } catch (e) { console.error(e.message) }
  }
  await doc.ref.update({ status: 'revoked', revokedAt: admin.firestore.FieldValue.serverTimestamp() })
  return reply.send({ success: true })
})

app.post('/api/admin/subscribers/:id/extend', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const { days } = req.body
  const doc = await db.collection('subscribers').doc(req.params.id).get()
  if (!doc.exists) return reply.code(404).send({ error: 'Non trovato' })
  const sub = doc.data()
  const currentExp = sub.expiresAt ? sub.expiresAt.toDate() : new Date()
  const newExp = currentExp > new Date() ? currentExp : new Date()
  newExp.setDate(newExp.getDate() + days)
  await doc.ref.update({
    expiresAt: admin.firestore.Timestamp.fromDate(newExp),
    status: 'active',
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  })
  return reply.send({ success: true, newExpiry: newExp })
})

// Payments
app.get('/api/admin/payments', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const snap = await db.collection('payments').orderBy('createdAt', 'desc').limit(100).get()
  return reply.send({ payments: snap.docs.map(d => ({ id: d.id, ...d.data() })) })
})

// Assign role manuale
app.post('/api/admin/assign-role', async (req, reply) => {
  const admin_ = await verifyAdmin(req, reply)
  if (!admin_) return
  const { discordId, roleId } = req.body
  await assignRole(discordId, roleId)
  return reply.send({ success: true })
})

// ── CRON: controlla pagamenti pending ogni 2 minuti ───────────
cron.schedule('*/2 * * * *', async () => {
  const snap = await db.collection('payments')
    .where('status', '==', 'pending')
    .get()

  for (const doc of snap.docs) {
    const pay = doc.data()
    const createdAtMs = pay.createdAtMs || 0

    // Scaduto dopo 2 ore
    if (Date.now() - createdAtMs > 2 * 60 * 60 * 1000) {
      await doc.ref.update({ status: 'expired' })
      continue
    }

    const result = await checkTRC20Payment(pay.walletAddress, pay.amount, doc.id, createdAtMs)

    if (result.found) {
      await doc.ref.update({
        status: 'confirmed',
        txHash: result.txHash,
        confirmedAt: admin.firestore.FieldValue.serverTimestamp()
      })

      // Crea/aggiorna subscriber
      const expiresAt = new Date()
      expiresAt.setDate(expiresAt.getDate() + (pay.days || 30))

      const existingSnap = await db.collection('subscribers')
        .where('discordId', '==', pay.discordId)
        .limit(1).get()

      if (!existingSnap.empty) {
        const existing = existingSnap.docs[0].data()
        const currentExp = existing.expiresAt ? existing.expiresAt.toDate() : new Date()
        const newExp = currentExp > new Date() ? currentExp : new Date()
        newExp.setDate(newExp.getDate() + (pay.days || 30))
        await existingSnap.docs[0].ref.update({
          status: 'active',
          expiresAt: admin.firestore.Timestamp.fromDate(newExp),
          planId: pay.planId,
          planName: pay.planName,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        })
      } else {
        await db.collection('subscribers').add({
          discordId: pay.discordId,
          discordUsername: pay.discordUsername,
          email: pay.email || '',
          planId: pay.planId,
          planName: pay.planName,
          status: 'active',
          expiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
          createdAt: admin.firestore.FieldValue.serverTimestamp()
        })
      }

      // Assegna ruolo Discord
      if (pay.discordId && pay.discordRoleId) {
        try { await assignRole(pay.discordId, pay.discordRoleId) } catch (e) { console.error(e.message) }
      }

      console.log(`✓ Pagamento confermato: ${pay.discordUsername} — ${pay.planName}`)
    }
  }
})

// ── CRON: controlla scadenze ogni ora ─────────────────────────
cron.schedule('0 * * * *', async () => {
  const now = admin.firestore.Timestamp.now()
  const snap = await db.collection('subscribers')
    .where('status', '==', 'active')
    .where('expiresAt', '<=', now)
    .get()

  for (const doc of snap.docs) {
    const sub = doc.data()
    await doc.ref.update({ status: 'expired' })
    if (sub.discordId) {
      const planDoc = await db.collection('plans').doc(sub.planId).get()
      if (planDoc.exists && planDoc.data().discordRoleId) {
        await revokeRole(sub.discordId, planDoc.data().discordRoleId)
      }
    }
    console.log(`⏰ Scaduto: ${sub.discordUsername}`)
  }
})

// ── START ─────────────────────────────────────────────────────
await initDiscordBot()
await app.listen({ port: Number(PORT), host: '0.0.0.0' })
console.log(`🚀 Server avviato su porta ${PORT}`)
