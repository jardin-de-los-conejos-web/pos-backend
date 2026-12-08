// Qué frutas lleva un licuado, leídas de las notas que escribe la app:
//   "Leche normal · Frutas: Banano 100 g, Fresa 60 g (licuado) · Con pajilla" → ['Banano', 'Fresa']
//   "Con agua · Mezcla para licuado de frutas: 201 g (papaya 67 g + …)"       → ['Mezcla de frutas']
//   Órdenes viejas: "Banano x2"                                                → ['Banano']
const FRUTAS = ['Banano', 'Fresa', 'Papaya', 'Melón', 'Piña', 'Mango', 'Durazno', 'Sandía', 'Mora']
const simple = t => String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
const conocida = t => FRUTAS.find(f => simple(t).startsWith(simple(f)))

function frutasDeLicuado(notas) {
  const n = String(notas || '')
  if (/Mezcla para licuado de frutas/i.test(n)) return ['Mezcla de frutas']
  const lista = n.match(/Frutas:\s*([^()|·]+)/i)
  const pedazos = lista
    ? lista[1].split(',')
    : [...n.matchAll(/(\p{L}[\p{L} ]*?)\s*x\s*\d+/giu)].map(m => m[1]).filter(conocida)
  const nombres = pedazos
    .map(p => conocida(p) || p.replace(/\s+[\d.,/½¼¾]+.*$/, '').trim())
    .filter(Boolean)
  return [...new Set(nombres)].sort((a, b) => a.localeCompare(b, 'es'))
}

module.exports = { frutasDeLicuado }
