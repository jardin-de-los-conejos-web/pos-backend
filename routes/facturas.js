// ═══════════════════════════════════════════════════════════════════════════
//  Facturas de proveedores (pantalla Gastos del iPad)
//
//    GET    /api/facturas?date=YYYY-MM-DD          Facturas de un día, con sus productos
//    GET    /api/facturas?from=...&to=...          Facturas de un rango
//    POST   /api/facturas                          Guarda una factura
//    DELETE /api/facturas/:id                      Borra una factura (supervisor)
//    POST   /api/facturas/leer                     Lee la FOTO de una factura con Claude Haiku y
//                                                  devuelve proveedor, número y productos (la app
//                                                  los pone en el formulario para revisarlos)
//    GET    /api/facturas/:id/foto                 La foto guardada de una factura
//
//  La lectura necesita la variable ANTHROPIC_API_KEY en Railway (cuenta de console.anthropic.com).
//
//  Cada factura:
//    · crea UN gasto en pos_expenses con su total. Si es "gasto del día" lleva la marca
//      [DIA] (resta en el cierre de caja); si es "general", no.
//    · por cada producto se elige si se SUMA al inventario o no. Si se suma, entra la
//      cantidad escrita (en la unidad del inventario), queda el movimiento y se actualiza
//      el costo por unidad con lo que se pagó.
//  Al borrarla se borra su gasto y se quita del inventario lo que había sumado.
//
//  Archivo nuevo, tablas nuevas.
// ═══════════════════════════════════════════════════════════════════════════
const express = require('express')
const router = express.Router()
const { sequelize } = require('../config/database')
const { requireSupervisor } = require('../middleware/auth')
const AnthropicSDK = require('@anthropic-ai/sdk')
const Anthropic = AnthropicSDK.default || AnthropicSDK.Anthropic || AnthropicSDK

const num = v => Number(v || 0)
const r2 = v => Math.round(v * 100) / 100
const r4 = v => Math.round(v * 10000) / 10000
const usuario = req => (req.user && (req.user.name || req.user.username)) || 'App iOS'
const FORMAS_PAGO = ['efectivo', 'tarjeta', 'transferencia', 'credito']
const MARCA_DIA = '[DIA] '
const MODELO_LECTURA = 'claude-haiku-5-5'
const MAX_FOTO_BYTES = 4 * 1024 * 1024
// Las mismas unidades que ofrece la app (FacturasAPI.unidades)
const UNIDADES = [
  'unidades', 'cajas', 'paquetes', 'bolsas', 'docenas', 'fardos', 'libras', 'onzas',
  'kilos', 'gramos', 'quintales', 'arrobas', 'litros', 'mililitros', 'galones',
  'botellas', 'latas', 'botes', 'frascos', 'sacos', 'costales', 'cubetas', 'rollos',
  'manojos', 'redes', 'bandejas', 'cartones', 'piezas', 'pares', 'sobres',
]

/** Foto en base64 (sin el prefijo data:) → { mime, buffer } o null si no sirve. */
function leerFoto(b64) {
  if (!b64 || typeof b64 !== 'string') return null
  const limpio = b64.replace(/^data:[^;]+;base64,/, '')
  const buffer = Buffer.from(limpio, 'base64')
  if (!buffer.length || buffer.length > MAX_FOTO_BYTES) return null
  const mime = buffer[0] === 0x89 ? 'image/png' : 'image/jpeg'
  return { mime, buffer, base64: limpio }
}

function todayGT() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Guatemala', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}
const esFecha = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))

let tablasListas = false
async function asegurarTablas() {
  if (tablasListas) return
  await sequelize.query(
    `CREATE TABLE IF NOT EXISTS facturas (
       id INT AUTO_INCREMENT PRIMARY KEY,
       fecha DATE NOT NULL,
       proveedor VARCHAR(150) NOT NULL,
       numero VARCHAR(60) NULL,
       forma_pago VARCHAR(20) NOT NULL DEFAULT 'efectivo',
       tipo_gasto VARCHAR(10) NOT NULL DEFAULT 'dia',
       total DECIMAL(10,2) NOT NULL DEFAULT 0,
       expense_id INT NULL,
       user_name VARCHAR(100) NULL,
       created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
       INDEX idx_fecha (fecha)
     )`
  )
  await sequelize.query(
    `CREATE TABLE IF NOT EXISTS factura_items (
       id INT AUTO_INCREMENT PRIMARY KEY,
       factura_id INT NOT NULL,
       producto VARCHAR(150) NOT NULL,
       cantidad DECIMAL(10,3) NOT NULL DEFAULT 0,
       unidad VARCHAR(30) NOT NULL DEFAULT 'unidades',
       precio DECIMAL(10,2) NOT NULL DEFAULT 0,
       inventory_item_id INT NULL,
       cantidad_inventario DECIMAL(10,3) NULL,
       INDEX idx_factura (factura_id)
     )`
  )
  await sequelize.query(
    `CREATE TABLE IF NOT EXISTS factura_fotos (
       factura_id INT PRIMARY KEY,
       mime VARCHAR(30) NOT NULL DEFAULT 'image/jpeg',
       data LONGBLOB NOT NULL
     )`
  )
  tablasListas = true
}

// ── Listar ───────────────────────────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    await asegurarTablas()
    let desde = req.query.from, hasta = req.query.to
    if (!esFecha(desde) || !esFecha(hasta)) {
      desde = hasta = esFecha(req.query.date) ? req.query.date : todayGT()
    }
    const [facturas] = await sequelize.query(
      `SELECT id, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha, proveedor, numero, forma_pago, tipo_gasto,
              total, expense_id, user_name, created_at,
              EXISTS(SELECT 1 FROM factura_fotos ff WHERE ff.factura_id = facturas.id) AS tiene_foto
       FROM facturas WHERE fecha BETWEEN ? AND ? ORDER BY fecha DESC, created_at DESC`,
      { replacements: [desde, hasta] }
    )
    if (facturas.length) {
      const [items] = await sequelize.query(
        `SELECT f.id, f.factura_id, f.producto, f.cantidad, f.unidad, f.precio, f.inventory_item_id,
                f.cantidad_inventario, i.name AS inventario_nombre, i.unit AS inventario_unidad
         FROM factura_items f LEFT JOIN inventory_items i ON i.id = f.inventory_item_id
         WHERE f.factura_id IN (?) ORDER BY f.id`,
        { replacements: [facturas.map(f => f.id)] }
      )
      for (const f of facturas) f.items = items.filter(i => i.factura_id === f.id)
    }
    const total = facturas.reduce((s, f) => s + num(f.total), 0)
    res.json({ success: true, from: desde, to: hasta, data: facturas, total: r2(total) })
  } catch (e) {
    console.error('facturas GET error:', e)
    res.status(500).json({ success: false, message: e.message })
  }
})

// ── Guardar ──────────────────────────────────────────────────────────────────
router.post('/', async (req, res) => {
  try { await asegurarTablas() } catch (e) { return res.status(500).json({ success: false, message: e.message }) }

  const b = req.body || {}
  const proveedor = String(b.proveedor || '').trim().slice(0, 150)
  const numero = String(b.numero || '').trim().slice(0, 60) || null
  const fecha = esFecha(b.fecha) ? b.fecha : todayGT()
  const formaPago = FORMAS_PAGO.includes(b.formaPago) ? b.formaPago : 'efectivo'
  const tipoGasto = b.tipoGasto === 'general' ? 'general' : 'dia'

  const lineas = (Array.isArray(b.lineas) ? b.lineas : [])
    .map(l => ({
      producto: String(l.producto || '').trim().slice(0, 150),
      cantidad: num(l.cantidad),
      unidad: String(l.unidad || 'unidades').trim().slice(0, 30) || 'unidades',
      precio: r2(num(l.precio)),
      itemId: l.sumarInventario && Number(l.itemId) > 0 ? Number(l.itemId) : null,
      cantidadInventario: num(l.cantidadInventario),
    }))
    .filter(l => l.producto)

  if (!proveedor) return res.status(400).json({ success: false, message: 'Escribe el proveedor' })
  if (!lineas.length) return res.status(400).json({ success: false, message: 'Agrega al menos un producto' })
  if (lineas.some(l => l.cantidad <= 0)) return res.status(400).json({ success: false, message: 'Cada producto necesita una cantidad' })
  if (lineas.some(l => l.itemId && l.cantidadInventario <= 0)) {
    return res.status(400).json({ success: false, message: 'Escribe cuánto se suma al inventario' })
  }
  const total = r2(lineas.reduce((s, l) => s + l.precio, 0))
  if (total <= 0) return res.status(400).json({ success: false, message: 'La factura necesita un total mayor a Q0' })

  const foto = b.foto ? leerFoto(b.foto) : null
  if (b.foto && !foto) return res.status(400).json({ success: false, message: 'La foto es muy grande o no se pudo leer' })

  const quien = usuario(req)
  const pagoTexto = { efectivo: 'efectivo', tarjeta: 'tarjeta', transferencia: 'transferencia', credito: 'crédito' }[formaPago]
  const descripcion = (tipoGasto === 'dia' ? MARCA_DIA : '') +
    `Factura${numero ? ' #' + numero : ''} · ${proveedor} (${lineas.length} producto${lineas.length === 1 ? '' : 's'}, ${pagoTexto})`

  const t = await sequelize.transaction()
  try {
    const [expenseId] = await sequelize.query(
      `INSERT INTO pos_expenses (expense_date, description, amount, user_name) VALUES (?, ?, ?, ?)`,
      { replacements: [fecha, descripcion.slice(0, 255), total, quien], transaction: t }
    )
    const [facturaId] = await sequelize.query(
      `INSERT INTO facturas (fecha, proveedor, numero, forma_pago, tipo_gasto, total, expense_id, user_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      { replacements: [fecha, proveedor, numero, formaPago, tipoGasto, total, expenseId, quien], transaction: t }
    )

    for (const l of lineas) {
      let itemId = null
      if (l.itemId) {
        const [[item]] = await sequelize.query(
          `SELECT id, name FROM inventory_items WHERE id = ? AND is_active = 1`,
          { replacements: [l.itemId], transaction: t }
        )
        if (!item) throw Object.assign(new Error(`El producto de inventario de "${l.producto}" ya no existe`), { status: 400 })
        itemId = item.id
        const costo = l.precio > 0 ? r4(l.precio / l.cantidadInventario) : null
        await sequelize.query(
          `UPDATE inventory_items SET quantity = quantity + ?, ${costo !== null ? 'cost_per_unit = ?, ' : ''}updated_at = NOW()
           WHERE id = ?`,
          { replacements: costo !== null ? [l.cantidadInventario, costo, itemId] : [l.cantidadInventario, itemId], transaction: t }
        )
        await sequelize.query(
          `INSERT INTO inventory_movements (item_id, type, quantity, reason, user_name, created_at)
           VALUES (?, 'entrada', ?, ?, ?, NOW())`,
          { replacements: [itemId, l.cantidadInventario,
                           `Factura${numero ? ' #' + numero : ''} · ${proveedor} · Q${l.precio.toFixed(2)}`.slice(0, 200), quien],
            transaction: t }
        )
      }
      await sequelize.query(
        `INSERT INTO factura_items (factura_id, producto, cantidad, unidad, precio, inventory_item_id, cantidad_inventario)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        { replacements: [facturaId, l.producto, l.cantidad, l.unidad, l.precio, itemId, itemId ? l.cantidadInventario : null],
          transaction: t }
      )
    }

    if (foto) {
      await sequelize.query(
        `INSERT INTO factura_fotos (factura_id, mime, data) VALUES (?, ?, ?)`,
        { replacements: [facturaId, foto.mime, foto.buffer], transaction: t }
      )
    }

    await t.commit()
    res.json({ success: true, data: { id: facturaId, expenseId, total } })
  } catch (e) {
    await t.rollback()
    console.error('facturas POST error:', e)
    res.status(e.status || 500).json({ success: false, message: e.message })
  }
})

// ── Borrar ───────────────────────────────────────────────────────────────────
router.delete('/:id', requireSupervisor, async (req, res) => {
  try { await asegurarTablas() } catch (e) { return res.status(500).json({ success: false, message: e.message }) }
  const t = await sequelize.transaction()
  try {
    const [[factura]] = await sequelize.query(
      `SELECT id, proveedor, numero, expense_id FROM facturas WHERE id = ?`,
      { replacements: [req.params.id], transaction: t }
    )
    if (!factura) { await t.rollback(); return res.status(404).json({ success: false, message: 'La factura no existe' }) }

    // Quitar del inventario lo que esta factura había sumado
    const [items] = await sequelize.query(
      `SELECT inventory_item_id, cantidad_inventario FROM factura_items
       WHERE factura_id = ? AND inventory_item_id IS NOT NULL`,
      { replacements: [factura.id], transaction: t }
    )
    for (const it of items) {
      const cant = num(it.cantidad_inventario)
      if (cant <= 0) continue
      await sequelize.query(
        `UPDATE inventory_items SET quantity = GREATEST(0, quantity - ?), updated_at = NOW() WHERE id = ?`,
        { replacements: [cant, it.inventory_item_id], transaction: t }
      )
      await sequelize.query(
        `INSERT INTO inventory_movements (item_id, type, quantity, reason, user_name, created_at)
         VALUES (?, 'salida', ?, ?, ?, NOW())`,
        { replacements: [it.inventory_item_id, cant,
                         `Factura borrada${factura.numero ? ' #' + factura.numero : ''} · ${factura.proveedor}`.slice(0, 200), usuario(req)],
          transaction: t }
      )
    }

    if (factura.expense_id) {
      await sequelize.query(`DELETE FROM pos_expenses WHERE id = ?`, { replacements: [factura.expense_id], transaction: t })
    }
    await sequelize.query(`DELETE FROM factura_items WHERE factura_id = ?`, { replacements: [factura.id], transaction: t })
    await sequelize.query(`DELETE FROM factura_fotos WHERE factura_id = ?`, { replacements: [factura.id], transaction: t })
    await sequelize.query(`DELETE FROM facturas WHERE id = ?`, { replacements: [factura.id], transaction: t })
    await t.commit()
    res.json({ success: true })
  } catch (e) {
    await t.rollback()
    console.error('facturas DELETE error:', e)
    res.status(500).json({ success: false, message: e.message })
  }
})

// ── Foto guardada ────────────────────────────────────────────────────────────
router.get('/:id/foto', async (req, res) => {
  try {
    await asegurarTablas()
    const [[f]] = await sequelize.query(
      `SELECT mime, data FROM factura_fotos WHERE factura_id = ?`, { replacements: [req.params.id] }
    )
    if (!f) return res.status(404).json({ success: false, message: 'Esta factura no tiene foto' })
    res.set('Content-Type', f.mime).set('Cache-Control', 'private, max-age=86400').send(f.data)
  } catch (e) {
    console.error('facturas GET foto error:', e)
    res.status(500).json({ success: false, message: e.message })
  }
})

// ── Leer la foto con Claude ──────────────────────────────────────────────────
const ESQUEMA_FACTURA = {
  type: 'object',
  additionalProperties: false,
  required: ['es_factura', 'proveedor', 'numero', 'forma_pago', 'lineas'],
  properties: {
    es_factura: { type: 'boolean', description: 'false si la foto no es una factura, recibo o nota de compra legible' },
    proveedor: { type: 'string', description: 'Nombre del negocio que vende. Vacío si no se ve.' },
    numero: { type: 'string', description: 'Número o serie de la factura. Vacío si no se ve.' },
    forma_pago: { type: 'string', enum: ['efectivo', 'tarjeta', 'transferencia', 'credito', 'desconocida'] },
    lineas: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['producto', 'cantidad', 'unidad', 'precio_unitario', 'precio_total'],
        properties: {
          producto: { type: 'string' },
          cantidad: { type: 'number' },
          unidad: { type: 'string', enum: UNIDADES },
          precio_unitario: { type: 'number', description: 'Precio de UNA unidad en quetzales. 0 si no se ve.' },
          precio_total: { type: 'number', description: 'Total de la línea en quetzales (cantidad × unitario). 0 si no se ve.' },
        },
      },
    },
  },
}

const INSTRUCCIONES = `Lees fotos de facturas, recibos y notas de compra de proveedores de un restaurante en Guatemala (precios en quetzales).
Saca el proveedor, el número de factura, la forma de pago y CADA producto comprado con su cantidad, unidad y precios.
- Copia el nombre del producto como aparece, corrigiendo solo abreviaturas obvias.
- La unidad debe ser una de la lista. Si la factura dice "lb" usa "libras", "cj" o "caja" usa "cajas", "pq" usa "paquetes", "doc" usa "docenas", "kg" usa "kilos", "lt" usa "litros", "u", "und" o nada usa "unidades".
- Si solo se ve el precio unitario, calcula el total; si solo se ve el total, calcula el unitario. Si no se ve ninguno, pon 0.
- No inventes productos ni cantidades: si una línea no se puede leer, déjala fuera.
- No incluyas como producto los subtotales, impuestos, descuentos ni el total general.`

router.post('/leer', async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({ success: false, message: 'Falta configurar la llave de lectura (ANTHROPIC_API_KEY) en el servidor' })
  }
  const foto = leerFoto((req.body || {}).foto)
  if (!foto) return res.status(400).json({ success: false, message: 'Manda una foto de la factura (máximo 4 MB)' })

  try {
    const client = new Anthropic()
    const respuesta = await client.messages.create({
      model: MODELO_LECTURA,
      max_tokens: 16000,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: ESQUEMA_FACTURA } },
      system: INSTRUCCIONES,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: foto.mime, data: foto.base64 } },
          { type: 'text', text: 'Lee esta factura.' },
        ],
      }],
    })

    if (respuesta.stop_reason === 'refusal') {
      return res.status(422).json({ success: false, message: 'No se pudo leer esta foto. Llena la factura a mano.' })
    }
    if (respuesta.stop_reason === 'max_tokens') {
      return res.status(422).json({ success: false, message: 'La factura es demasiado larga para leerla de una vez. Llena el resto a mano.' })
    }
    const texto = respuesta.content.filter(c => c.type === 'text').map(c => c.text).join('')
    const datos = JSON.parse(texto)
    if (!datos.es_factura) {
      return res.status(422).json({ success: false, message: 'La foto no parece una factura. Intenta con otra foto más clara.' })
    }
    console.log(`facturas leer: ${datos.lineas.length} líneas · tokens ${respuesta.usage.input_tokens}+${respuesta.usage.output_tokens}`)
    res.json({ success: true, data: datos })
  } catch (e) {
    console.error('facturas leer error:', e)
    let message = 'No se pudo leer la factura. Intenta de nuevo o llénala a mano.'
    if (e instanceof AnthropicSDK.AuthenticationError || e instanceof AnthropicSDK.PermissionDeniedError) {
      message = 'La llave de lectura (ANTHROPIC_API_KEY) no es válida'
    } else if (e instanceof AnthropicSDK.RateLimitError) {
      message = 'Se leyeron muchas facturas seguidas. Espera un minuto e intenta de nuevo.'
    } else if (e instanceof AnthropicSDK.PaymentRequiredError || /credit balance/i.test(e.message || '')) {
      message = 'Se acabó el saldo de la cuenta de lectura. Hay que recargar en console.anthropic.com.'
    } else if (e instanceof AnthropicSDK.APIConnectionError) {
      message = 'No hubo conexión con el servicio de lectura. Intenta de nuevo.'
    }
    res.status(502).json({ success: false, message })
  }
})

module.exports = router
