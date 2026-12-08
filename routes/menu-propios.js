// ═══════════════════════════════════════════════════════════════════════════
//  Productos que el negocio agrega desde el iPad (Estadísticas → Precios y fotos)
//
//    POST   /api/menu/propios       Crea el producto con su receta y su foto
//    PUT    /api/menu/propios/:id   Lo cambia (la receta que llega reemplaza a la anterior)
//    DELETE /api/menu/propios/:id   Lo quita del menú (lo ya vendido no se toca)
//
//    { nombre, precio, categoria_id, receta: [{ item_id, cantidad }], foto?: "<base64>", sin_foto?: true }
//    La cantidad va en la unidad en que está el producto en el inventario.
//
//  Son productos normales de la tabla products; se reconocen porque su id_key empieza con "nuevo_".
//  Con esa marca la app no les aplica lo que hace por nombre con los demás (elegir carne, fruta…).
//  Producto, receta y foto se guardan en una transacción: queda todo o nada.
// ═══════════════════════════════════════════════════════════════════════════
const express = require('express')
const router = express.Router()
const { sequelize } = require('../config/database')
const { requireSupervisor } = require('../middleware/auth')
const { asegurarTabla, leerFoto, guardarAjuste } = require('./menu-ajustes')

const falla = (status, message) => Object.assign(new Error(message), { status })

function leer(b = {}) {
  const nombre = String(b.nombre || '').replace(/\s+/g, ' ').trim()
  if (nombre.length < 2 || nombre.length > 80) throw falla(400, 'Escribe el nombre del producto (de 2 a 80 letras)')
  const precio = b.precio === null || b.precio === '' ? NaN : Number(b.precio)
  if (!(precio >= 0 && precio <= 99999)) throw falla(400, 'Escribe un precio válido')
  const categoria = Number(b.categoria_id)
  if (!Number.isInteger(categoria)) throw falla(400, 'Elige la categoría')
  if (!Array.isArray(b.receta) || b.receta.length > 60) throw falla(400, 'La receta no es válida')
  const receta = b.receta.map(r => ({ item: Number(r?.item_id), cantidad: Number(r?.cantidad) }))
  // product_recipes guarda 4 decimales: algo más chico quedaría en 0 y no descontaría
  if (receta.some(r => !Number.isInteger(r.item) || !(r.cantidad >= 0.0001 && r.cantidad <= 99999))) {
    throw falla(400, 'Revisa las cantidades de la receta')
  }
  if (new Set(receta.map(r => r.item)).size !== receta.length) throw falla(400, 'Hay un ingrediente repetido en la receta')
  const foto = b.foto ? leerFoto(b.foto) : null
  if (b.foto && !foto) throw falla(400, 'La foto no se pudo leer o es muy grande')
  return { nombre, precio, categoria, receta, foto, sinFoto: Boolean(b.sin_foto) }
}

async function buscar(id, transaction) {
  const [[p]] = await sequelize.query(
    `SELECT id, name FROM products WHERE id = ? AND is_active = 1 AND id_key LIKE 'nuevo\\_%' FOR UPDATE`,
    { replacements: [Number(id) || 0], transaction })
  if (!p) throw falla(404, 'Ese producto ya no está en el menú')
  return p
}

const quitarReceta = (nombre, transaction) => sequelize.query(
  `UPDATE product_recipes SET is_active = 0 WHERE product_name = ? AND is_active = 1`, { replacements: [nombre], transaction })

/** En mesas y Para llevar la receta se descuenta al cobrar y se busca por nombre: mientras el producto
 *  esté en una cuenta sin cobrar no se le quita ni se le cambia el nombre. */
async function sinCuentasAbiertas(nombre, accion, transaction) {
  const [[c]] = await sequelize.query(
    `SELECT COALESCE(t.name, NULLIF(o.customer_name, ''), o.order_number) AS cuenta
     FROM order_items oi JOIN orders o ON o.id = oi.order_id LEFT JOIN tables t ON t.id = o.table_id
     WHERE TRIM(oi.product_name) = ? AND oi.status <> 'cancelled'
       AND o.status IN ('open', 'in_progress', 'ready', 'delivered') ORDER BY o.id DESC LIMIT 1`,
    { replacements: [nombre.trim()], transaction })
  if (c) throw falla(409, `"${nombre}" está en una cuenta sin cobrar (${c.cuenta}). Cóbrala antes de ${accion}`)
}

async function guardar(req, id) {
  const d = leer(req.body)
  await asegurarTabla()
  return sequelize.transaction(async (transaction) => {
    const q = (sql, replacements) => sequelize.query(sql, { replacements, transaction })
    // Con la categoría bloqueada, dos toques seguidos en Guardar no crean el producto dos veces
    const [[cat]] = await q(`SELECT id FROM categories WHERE id = ? FOR UPDATE`, [d.categoria])
    if (!cat) throw falla(400, 'Esa categoría ya no existe')
    const actual = id ? await buscar(id, transaction) : null

    const [[mismo]] = await q(`SELECT id FROM products WHERE TRIM(name) = ? AND is_active = 1 AND id <> ? LIMIT 1`,
      [d.nombre, actual?.id || 0])
    if (mismo) throw falla(409, `Ya hay un producto llamado "${d.nombre}"`)
    // Las recetas van por nombre: si ya hay una de otro producto, se descontarían las dos juntas
    if (actual && actual.name.trim().toLowerCase() !== d.nombre.toLowerCase()) {
      await sinCuentasAbiertas(actual.name, 'cambiarle el nombre', transaction)
    }
    if (actual) await quitarReceta(actual.name, transaction)
    const [[otra]] = await q(`SELECT id FROM product_recipes WHERE TRIM(product_name) = ? AND is_active = 1 LIMIT 1`, [d.nombre])
    if (otra) throw falla(409, `Ya hay una receta llamada "${d.nombre}" en Inventario. Usa otro nombre`)

    let productoId = actual?.id
    if (actual) {
      await q(`UPDATE products SET name = ?, price = ?, category_id = ?, updated_at = NOW() WHERE id = ?`,
        [d.nombre, d.precio, d.categoria, actual.id])
    } else {
      const clave = `nuevo_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
      ;[productoId] = await sequelize.query(
        `INSERT INTO products (id_key, name, price, category_id, is_available, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 1, NOW(), NOW())`,
        { replacements: [clave, d.nombre, d.precio, d.categoria], type: sequelize.QueryTypes.INSERT, transaction })
    }

    for (const r of d.receta) {
      const [[item]] = await q(`SELECT unit FROM inventory_items WHERE id = ? AND is_active = 1`, [r.item])
      if (!item) throw falla(400, 'Un ingrediente de la receta ya no está en el inventario')
      await q(`INSERT INTO product_recipes (product_name, inventory_item_id, quantity_used, unit, is_active) VALUES (?, ?, ?, ?, 1)`,
        [d.nombre, r.item, r.cantidad, item.unit])
    }

    if (d.foto) await guardarAjuste(`p${productoId}`, d.foto, req.user, transaction)
    else if (d.sinFoto) {
      await guardarAjuste(`p${productoId}`, { foto: null, foto_mime: null, foto_version: null, sin_foto: 1 }, req.user, transaction)
    }
    return productoId
  })
}

const responder = (texto, accion) => async (req, res) => {
  try {
    const id = await accion(req)
    res.json({ success: true, data: { id }, message: texto })
  } catch (e) {
    if (!e.status) console.error('menu propios error:', e.message)
    res.status(e.status || 500).json({ success: false, message: e.status ? e.message : 'No se pudo guardar. Intenta de nuevo' })
  }
}

router.post('/propios', requireSupervisor, responder('Producto agregado', req => guardar(req)))
router.put('/propios/:id', requireSupervisor, responder('Producto guardado', req => guardar(req, req.params.id)))
router.delete('/propios/:id', requireSupervisor, responder('Producto quitado', req =>
  sequelize.transaction(async (transaction) => {
    const p = await buscar(req.params.id, transaction)
    await sinCuentasAbiertas(p.name, 'quitarlo', transaction)
    await sequelize.query(`UPDATE products SET is_active = 0, updated_at = NOW() WHERE id = ?`, { replacements: [p.id], transaction })
    await quitarReceta(p.name, transaction)
    return p.id
  })))

module.exports = router
