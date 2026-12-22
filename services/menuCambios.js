// ═══════════════════════════════════════════════════════════════════════════
//  Cambios del menú pedidos en diciembre de 2026 (se aplican UNA sola vez)
//
//    · Carne por taco o producto: pastor 50 g, asada 50 g, pollo 35 g (la porción lleva 2 tacos).
//    · "… de Cerdo" pasa a llamarse "… de Pastor". Las recetas de "… de Cerdo" se dejan activas
//      (con los gramos nuevos) para los iPads que todavía no tengan la versión nueva de la app.
//    · Asada: proteína nueva en los mismos productos, con su propio inventario.
//    · Torta (Q30) y Porción de Papas Fritas (Q15): productos nuevos con su receta.
//    · Combo Hamburguesa: ahora lleva 70 g de papas fritas.
//    · (9 dic) Porción 2 Tacos combinada también pastor + asada y pollo + asada.
//    · (21 dic) Crepa de Nutella a Q30.
//    · (22 dic) Precios del menú impreso (tacos, asada, bebidas, crepas y FresAle).
//
//  Queda anotado en `cambios_aplicados`: si después cambian una receta o un precio a mano, el
//  servidor ya no lo vuelve a tocar. Todo va en una transacción: se aplica completo o nada.
//  Los productos nuevos del inventario se crean en 0; hay que ponerles su existencia.
// ═══════════════════════════════════════════════════════════════════════════
const { sequelize } = require('../config/database')
const { unidadPeso } = require('./recetasAlEnviar')

const CLAVE = 'menu-2026-12'
const CLAVE_ASADA_COMBINADA = 'menu-2026-12-combinada-asada'
const CLAVE_CREPA_30 = 'menu-2026-12-crepa-30'
const CLAVE_PRECIOS_MENU = 'menu-2026-12-precios-impresos'

/** Precios del menú impreso (22 dic 2026). Productos del servidor, por nombre. */
const PRECIOS_MENU = [
  ['Gringa', 23], ['Refa', 17], ['Taqueso', 22], ['Porción 2 Tacos', 28], ['Taco Individual', 16],
  ['Gringa del Jefe', 30], ['Quesadilla', 12], ['Torta', 30], ['Porción de Papas Fritas', 15],
  ['Gaseosa', 12], ['Agua Pura', 12], ['Té Frío', 16], ['Cimarrona', 28], ['Mineral Preparada', 32],
  ['Fresco natural', 20], ['Café', 15], ['Cappuccino', 20],
  ['Crepa de Nutella', 28], ['Bola de Helado', 9],
  ['Nutellada Bowl 12oz', 45], ['Nutellada Bowl 16oz', 50], ['Nube de Crema Bowl 12oz', 38], ['Nube de Crema Bowl 16oz', 43],
]
/** Precios de lo que arma la app (se guardan en menu_ajustes, igual que en Precios y fotos). */
const PRECIOS_APP = [
  ['local_asada_tacoindividual', 18], ['local_asada_porcion2tacos', 30], ['local_asada_gringa', 25],
  ['local_asada_gringadeljefe', 32], ['local_asada_refa', 19], ['local_asada_taqueso', 24],
  ['local_crepa_1_frutas', 33], ['local_crepa_2_frutas', 36], ['local_crepa_3_frutas', 39],
  ['local_licuado_agua', 19], ['local_licuado_normal', 21], ['local_combo_hamburguesa', 35],
]
const CON_CARNE = [
  ['Taco Individual', 1], ['Porción 2 Tacos', 2], ['Taqueso', 1], ['Gringa', 1],
  ['Gringa del Jefe', 1], ['Refa', 1], ['Refa Preparada', 1],
]
const GRAMOS = { pastor: 50, asada: 50, pollo: 35 }

let estado = 'pendiente'

/** Consultas dentro de la transacción y los dos ayudantes de los cambios del menú. */
function herramientas(t) {
  const q = (sql, replacements = []) => sequelize.query(sql, { replacements, transaction: t })

  /** Busca un producto del inventario por nombre (y de peso o de piezas); si no está, lo crea en 0. */
  const insumo = async (nombres, enGramos, crear = true) => {
    for (const nombre of nombres) {
      const [filas] = await q(
        `SELECT id, unit, is_active FROM inventory_items WHERE TRIM(name) = ? ORDER BY is_active DESC, id ASC`, [nombre])
      const item = filas.find(f => Boolean(unidadPeso(f.unit)) === enGramos)
      if (!item) continue
      if (!item.is_active) await q(`UPDATE inventory_items SET is_active = 1 WHERE id = ?`, [item.id])
      return item
    }
    if (!crear) throw new Error(`No está "${nombres[0]}" en el inventario`)
    const unit = enGramos ? 'g' : 'unidades'
    const [id] = await sequelize.query(
      `INSERT INTO inventory_items (name, quantity, unit, min_stock, cost_per_unit, category) VALUES (?, 0, ?, 0, 0, 'alimentos')`,
      { replacements: [nombres[0], unit], type: sequelize.QueryTypes.INSERT, transaction: t }
    )
    return { id, unit }
  }

  /** Deja UNA sola línea activa de ese ingrediente en la receta, con esa cantidad. */
  const linea = async (producto, item, cantidad, unidad) => {
    const [filas] = await q(
      `SELECT id FROM product_recipes WHERE product_name = ? AND inventory_item_id = ? ORDER BY is_active DESC, id DESC`,
      [producto, item.id])
    if (!filas.length) {
      await q(`INSERT INTO product_recipes (product_name, inventory_item_id, quantity_used, unit, is_active) VALUES (?, ?, ?, ?, 1)`,
        [producto, item.id, cantidad, unidad])
      return
    }
    await q(`UPDATE product_recipes SET is_active = 0 WHERE product_name = ? AND inventory_item_id = ?`, [producto, item.id])
    await q(`UPDATE product_recipes SET quantity_used = ?, unit = ?, is_active = 1 WHERE id = ?`, [cantidad, unidad, filas[0].id])
  }

  return { q, insumo, linea }
}

/** Corre `cambio` una sola vez (queda anotado con `clave`), todo en una transacción. */
async function unaVez(clave, cambio) {
  await sequelize.query(
    `CREATE TABLE IF NOT EXISTS cambios_aplicados (
       clave VARCHAR(60) PRIMARY KEY,
       created_at DATETIME DEFAULT CURRENT_TIMESTAMP
     )`
  )
  await sequelize.transaction(async (t) => {
    // Si otro proceso lo está aplicando, este espera aquí y luego ve que ya está
    const [, nuevas] = await sequelize.query(
      `INSERT IGNORE INTO cambios_aplicados (clave) VALUES (?)`,
      { replacements: [clave], type: sequelize.QueryTypes.INSERT, transaction: t }
    )
    if (nuevas) await cambio(herramientas(t))
  })
}

async function aplicar() {
  try {
    await unaVez(CLAVE, async ({ q, insumo, linea }) => {

      const pastor = await insumo(['Carne', 'Pastor', 'Carne al pastor'], true, false)
      const pollo = await insumo(['Bolsitas de Pollo', 'Pollo'], true, false)
      const asada = await insumo(['Asada', 'Carne asada'], true)
      const carnes = [pastor.id, pollo.id, asada.id]

      for (const [base, tacos] of CON_CARNE) {
        // Tortillas y queso: lo mismo que ya lleva la receta de cerdo (o la de pollo si no hubiera)
        let resto = []
        for (const de of [`${base} de Cerdo`, `${base} de Pollo`]) {
          if (resto.length) break
          ;[resto] = await q(
            `SELECT inventory_item_id AS id, quantity_used, unit FROM product_recipes
             WHERE product_name = ? AND is_active = 1 AND inventory_item_id NOT IN (?)`, [de, carnes])
        }
        for (const nombre of [`${base} de Pastor`, `${base} de Asada`]) {
          for (const r of resto) await linea(nombre, r, r.quantity_used, r.unit)
        }
        await linea(`${base} de Pastor`, pastor, GRAMOS.pastor * tacos, 'g')
        await linea(`${base} de Cerdo`, pastor, GRAMOS.pastor * tacos, 'g')
        await linea(`${base} de Asada`, asada, GRAMOS.asada * tacos, 'g')
        await linea(`${base} de Pollo`, pollo, GRAMOS.pollo * tacos, 'g')
      }
      await linea('Porción 2 Tacos Combinados', pastor, GRAMOS.pastor, 'g')
      await linea('Porción 2 Tacos Combinados', pollo, GRAMOS.pollo, 'g')

      // ── Torta, papas fritas y combo ──
      const papas = await insumo(['Papas fritas', 'Papas a la francesa', 'Papas'], true)
      await linea('Torta', await insumo(['Embutidos', 'Embutido'], true), 100, 'g')
      await linea('Torta', await insumo(['Jamón', 'Jamones'], false), 1, 'unidades')
      await linea('Torta', await insumo(['Queso'], false, false), 2, 'unidades')
      await linea('Torta', await insumo(['Pan de torta', 'Pan para torta', 'Pan de tortas'], false), 1, 'unidades')
      await linea('Porción de Papas Fritas', papas, 140, 'g')
      await linea('Combo Hamburguesa', papas, 70, 'g')
      // Verdura de la hamburguesa: la descuenta la app, porque el cliente puede pedirla sin algo
      for (const n of ['Hojas de lechuga', 'Rodajas de tomate', 'Rodajas de cebolla']) await insumo([n], false)

      const [[comida]] = await q(
        `SELECT id FROM categories WHERE name LIKE '%comida%' ORDER BY is_active DESC, id ASC LIMIT 1`)
      if (!comida) throw new Error('No encontré la categoría Comida')
      for (const [clave, nombre, precio] of [['torta', 'Torta', 30], ['porcion_papas_fritas', 'Porción de Papas Fritas', 15]]) {
        const [[ya]] = await q(`SELECT id FROM products WHERE name = ? OR id_key = ? LIMIT 1`, [nombre, clave])
        if (ya) {
          await q(`UPDATE products SET name = ?, price = ?, is_active = 1, is_available = 1, updated_at = NOW() WHERE id = ?`,
            [nombre, precio, ya.id])
        } else {
          await q(`INSERT INTO products (id_key, name, price, category_id, is_available, is_active, created_at, updated_at)
                   VALUES (?, ?, ?, ?, 1, 1, NOW(), NOW())`, [clave, nombre, precio, comida.id])
        }
      }
      console.log('✅ Cambios del menú de diciembre 2026 aplicados')
    })

    // Porción de 2 tacos combinada también con asada (pedido el 9 de diciembre de 2026)
    await unaVez(CLAVE_ASADA_COMBINADA, async ({ q, insumo, linea }) => {
      const pastor = await insumo(['Carne', 'Pastor', 'Carne al pastor'], true, false)
      const pollo = await insumo(['Bolsitas de Pollo', 'Pollo'], true, false)
      const asada = await insumo(['Asada', 'Carne asada'], true)
      // Tortillas: las mismas que la combinada de pastor y pollo
      const [resto] = await q(
        `SELECT inventory_item_id AS id, quantity_used, unit FROM product_recipes
         WHERE product_name = 'Porción 2 Tacos Combinados' AND is_active = 1 AND inventory_item_id NOT IN (?)`,
        [[pastor.id, pollo.id, asada.id]])
      if (!resto.length) throw new Error('La Porción 2 Tacos Combinados no tiene tortillas en su receta')
      for (const [nombre, carnes] of [['Porción 2 Tacos Combinados Pastor y Asada', [[pastor, 'pastor'], [asada, 'asada']]],
                                      ['Porción 2 Tacos Combinados Pollo y Asada', [[pollo, 'pollo'], [asada, 'asada']]]]) {
        for (const r of resto) await linea(nombre, r, r.quantity_used, r.unit)
        for (const [item, carne] of carnes) await linea(nombre, item, GRAMOS[carne], 'g')
      }
      console.log('✅ Porción 2 tacos combinada con asada aplicada')
    })

    // Crepa: una sola, con Nutella a Q30 (cada fruta suma Q3 en la app). Pedido el 21 de diciembre de 2026.
    await unaVez(CLAVE_CREPA_30, async ({ q }) => {
      await q(`UPDATE products SET price = 30, updated_at = NOW()
               WHERE (TRIM(name) IN ('Crepa de Nutella', 'Crepa Nutella') OR id_key = 'crepanutella')
                 AND (id_key IS NULL OR id_key NOT LIKE 'nuevo\\_%')`)
      console.log('✅ Crepa de Nutella a Q30')
    })

    // Precios del menú impreso (pedido el 22 de diciembre de 2026).
    // La tabla de ajustes se crea antes: un CREATE TABLE dentro de la transacción la cerraría.
    await require('../routes/menu-ajustes').asegurarTabla()
    await unaVez(CLAVE_PRECIOS_MENU, async ({ q }) => {
      for (const [nombre, precio] of PRECIOS_MENU) {
        await q(`UPDATE products SET price = ?, updated_at = NOW()
                 WHERE TRIM(name) = ? AND (id_key IS NULL OR id_key NOT LIKE 'nuevo\\_%')`, [precio, nombre])
      }
      for (const [clave, precio] of PRECIOS_APP) {
        await q(`INSERT INTO menu_ajustes (clave, precio, user_name) VALUES (?, ?, 'Menú impreso')
                 ON DUPLICATE KEY UPDATE precio = VALUES(precio), user_name = VALUES(user_name)`, [clave, precio])
      }
      console.log('✅ Precios del menú impreso aplicados')
    })
    estado = 'aplicado'
  } catch (e) {
    estado = 'error'
    console.error('⚠️ Cambios del menú de diciembre 2026 (lo que falló no se aplicó):', e.message)
  }
}

/** En estadísticas, lo vendido antes como "… de Cerdo" se junta con "… de Pastor". */
const DE_CERDO = new Set(CON_CARNE.map(([base]) => `${base} de cerdo`.toLowerCase()))
const nombreActual = (nombre) => {
  const n = String(nombre || '')
  // Solo los del cambio: un producto nuevo como "Chuleta de Cerdo" conserva su nombre
  return DE_CERDO.has(n.trim().toLowerCase()) ? n.replace(/ de cerdo\s*$/i, ' de Pastor') : n
}

module.exports = { aplicar, nombreActual, estado: () => estado }
