// ═══════════════════════════════════════════════════════════════════════════
//  Precios y fotos del menú que el negocio cambia desde el iPad
//  (Estadísticas → Precios y fotos)
//
//    GET /api/menu/ajustes          Lo que se ha cambiado de cada producto
//    PUT /api/menu/ajustes/:clave   Cambia precio o foto (supervisor)
//                                   { precio: 35 } · { foto: "<base64>" } · { sin_foto: true } · { original: true }
//    GET /api/menu/foto/:clave      La foto (pública: son las fotos del menú)
//
//  La clave dice qué producto es:
//    p12              → producto 12 de la tabla products (su precio se guarda ahí mismo)
//    local_gaseosa…   → producto que arma la app (Gaseosa, Combo Hamburguesa, Licuado…)
// ═══════════════════════════════════════════════════════════════════════════
const express = require('express')
const router = express.Router()
const { sequelize } = require('../config/database')
const { requireSupervisor } = require('../middleware/auth')

const CLAVE = /^(p\d{1,9}|local_[a-z0-9_]{1,60})$/
const MAX_FOTO_BYTES = 3 * 1024 * 1024

let tabla
function asegurarTabla() {
  if (!tabla) {
    tabla = sequelize.query(
      `CREATE TABLE IF NOT EXISTS menu_ajustes (
         clave VARCHAR(70) PRIMARY KEY,
         precio DECIMAL(10,2) NULL,
         sin_foto TINYINT(1) NOT NULL DEFAULT 0,
         foto MEDIUMBLOB NULL,
         foto_mime VARCHAR(30) NULL,
         foto_version BIGINT NULL,
         user_name VARCHAR(100) NULL,
         updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
       )`
    ).catch(e => { tabla = null; throw e })
  }
  return tabla
}

/** Foto en base64 → columnas de menu_ajustes; null si no es JPG/PNG o es muy grande. */
function leerFoto(base64) {
  const foto = Buffer.from(String(base64).replace(/^data:[^;]+;base64,/, ''), 'base64')
  const mime = foto[0] === 0xff && foto[1] === 0xd8 ? 'image/jpeg' : foto[0] === 0x89 && foto[1] === 0x50 ? 'image/png' : null
  if (!mime || foto.length > MAX_FOTO_BYTES) return null
  return { foto, foto_mime: mime, foto_version: Date.now(), sin_foto: 0 }
}

/** `cambios`: solo columnas de menu_ajustes puestas por el servidor, nunca nombres que vengan de la petición. */
async function guardarAjuste(clave, cambios, user, transaction) {
  const datos = { ...cambios, user_name: String(user?.name || '').slice(0, 100) || null }
  const cols = Object.keys(datos)
  await sequelize.query(
    `INSERT INTO menu_ajustes (clave, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})
     ON DUPLICATE KEY UPDATE ${cols.map(c => `${c} = VALUES(${c})`).join(', ')}`,
    { replacements: [clave, ...Object.values(datos)], transaction }
  )
}

router.get('/ajustes', async (req, res) => {
  try {
    await asegurarTabla()
    const [filas] = await sequelize.query(`SELECT clave, precio, sin_foto, foto_version FROM menu_ajustes`)
    res.json({
      success: true,
      data: filas.map(f => ({
        clave: f.clave,
        precio: f.precio == null ? null : Number(f.precio),
        sin_foto: Boolean(f.sin_foto),
        foto_version: f.foto_version == null ? null : Number(f.foto_version),
      })),
    })
  } catch (e) {
    console.error('menu ajustes GET error:', e)
    res.status(500).json({ success: false, message: e.message })
  }
})

router.put('/ajustes/:clave', requireSupervisor, async (req, res) => {
  const { clave } = req.params
  const b = req.body || {}
  const error = message => res.status(400).json({ success: false, message })
  if (!CLAVE.test(clave)) return error('Producto inválido')

  const cambios = {}
  let precioProducto = null
  if (b.precio !== undefined) {
    const precio = b.precio === null || b.precio === '' ? NaN : Number(b.precio)
    if (!(precio >= 0 && precio <= 99999)) return error('Escribe un precio válido')
    if (clave.startsWith('p')) precioProducto = precio
    else cambios.precio = precio
  }
  if (b.foto) {
    const foto = leerFoto(b.foto)
    if (!foto) return error('La foto no se pudo leer o es muy grande')
    Object.assign(cambios, foto)
  } else if (b.sin_foto || b.original) {
    Object.assign(cambios, { foto: null, foto_mime: null, foto_version: null, sin_foto: b.sin_foto ? 1 : 0 })
  }
  if (precioProducto === null && !Object.keys(cambios).length) return error('No hay nada que cambiar')

  try {
    await asegurarTabla()
    await sequelize.transaction(async (transaction) => {
      if (clave.startsWith('p')) {
        const [[p]] = await sequelize.query(
          `SELECT id FROM products WHERE id = ? AND is_active = 1`, { replacements: [Number(clave.slice(1))], transaction })
        if (!p) throw Object.assign(new Error('Ese producto ya no está en el menú'), { status: 404 })
        if (precioProducto !== null) {
          await sequelize.query(`UPDATE products SET price = ?, updated_at = NOW() WHERE id = ?`,
            { replacements: [precioProducto, p.id], transaction })
        }
      }
      if (Object.keys(cambios).length) await guardarAjuste(clave, cambios, req.user, transaction)
    })
    res.json({ success: true, message: 'Guardado' })
  } catch (e) {
    if (!e.status) console.error('menu ajustes PUT error:', e.message)
    res.status(e.status || 500).json({ success: false, message: e.message })
  }
})

router.get('/foto/:clave', async (req, res) => {
  try {
    if (!CLAVE.test(req.params.clave)) return res.status(404).end()
    await asegurarTabla()
    const [[f]] = await sequelize.query(
      `SELECT foto, foto_mime FROM menu_ajustes WHERE clave = ? AND foto IS NOT NULL`, { replacements: [req.params.clave] })
    if (!f) return res.status(404).json({ success: false, message: 'Sin foto' })
    // La dirección lleva ?v=<versión>: si cambian la foto cambia la dirección
    res.set('Content-Type', f.foto_mime).set('X-Content-Type-Options', 'nosniff')
      .set('Cache-Control', 'public, max-age=31536000').send(f.foto)
  } catch (e) {
    console.error('menu foto GET error:', e.message)
    res.status(500).json({ success: false, message: 'No se pudo cargar la foto' })
  }
})

module.exports = Object.assign(router, { asegurarTabla, leerFoto, guardarAjuste })
