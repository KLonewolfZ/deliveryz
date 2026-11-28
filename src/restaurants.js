// Demo restaurants in central Bangkok with menus. Used by the simulator, the
// restaurant app login screen and POST /api/orders (restaurantId -> pickup, name).

export const RESTAURANTS = [
  { id: 'khaoman-pratunam', name: 'ข้าวมันไก่ประตูน้ำ', lat: 13.7510, lng: 100.5410, menu: [
    { id: 'km1', name: 'ข้าวมันไก่ต้ม', price: 50 }, { id: 'km2', name: 'ข้าวมันไก่ทอด', price: 55 },
    { id: 'km3', name: 'ข้าวมันไก่รวม', price: 60 }, { id: 'km4', name: 'ซุปฟัก', price: 20 },
    { id: 'km5', name: 'ตับไก่', price: 30 }, { id: 'km6', name: 'น้ำเก๊กฮวย', price: 20 } ] },
  { id: 'kuayteow-saphankwai', name: 'ก๋วยเตี๋ยวเรือสะพานควาย', lat: 13.7930, lng: 100.5480, menu: [
    { id: 'kt1', name: 'ก๋วยเตี๋ยวเรือหมู', price: 25 }, { id: 'kt2', name: 'ก๋วยเตี๋ยวเรือเนื้อ', price: 30 },
    { id: 'kt3', name: 'เกาเหลา', price: 40 }, { id: 'kt4', name: 'หมูกรอบ', price: 50 },
    { id: 'kt5', name: 'ชาเย็น', price: 25 } ] },
  { id: 'somtam-silom', name: 'ส้มตำสีลม', lat: 13.7280, lng: 100.5310, menu: [
    { id: 'st1', name: 'ส้มตำไทย', price: 50 }, { id: 'st2', name: 'ส้มตำปูปลาร้า', price: 55 },
    { id: 'st3', name: 'ไก่ย่าง', price: 120 }, { id: 'st4', name: 'คอหมูย่าง', price: 90 },
    { id: 'st5', name: 'ข้าวเหนียว', price: 10 }, { id: 'st6', name: 'ลาบหมู', price: 70 } ] },
  { id: 'padthai-banthat', name: 'ผัดไทยบรรทัดทอง', lat: 13.7440, lng: 100.5200, menu: [
    { id: 'pt1', name: 'ผัดไทยกุ้งสด', price: 80 }, { id: 'pt2', name: 'ผัดไทยห่อไข่', price: 90 },
    { id: 'pt3', name: 'หอยทอด', price: 70 }, { id: 'pt4', name: 'น้ำส้มคั้น', price: 40 } ] },
  { id: 'coffee-asok', name: 'ร้านกาแฟอโศก', lat: 13.7370, lng: 100.5600, menu: [
    { id: 'cf1', name: 'อเมริกาโน่เย็น', price: 60 }, { id: 'cf2', name: 'ลาเต้เย็น', price: 70 },
    { id: 'cf3', name: 'ชาไทยเย็น', price: 55 }, { id: 'cf4', name: 'ครัวซองต์', price: 65 },
    { id: 'cf5', name: 'บราวนี่', price: 55 } ] },
  { id: 'dimsum-yaowarat', name: 'ติ่มซำเยาวราช', lat: 13.7400, lng: 100.5090, menu: [
    { id: 'ds1', name: 'ขนมจีบกุ้ง', price: 45 }, { id: 'ds2', name: 'ฮะเก๋า', price: 50 },
    { id: 'ds3', name: 'ซาลาเปาหมูแดง', price: 35 }, { id: 'ds4', name: 'โจ๊กหมู', price: 60 },
    { id: 'ds5', name: 'ชาจีน', price: 20 } ] },
];

export const restaurantById = (id) => RESTAURANTS.find((r) => r.id === id) ?? null;

/** Turn [{id, qty, note?}] into priced line items using the restaurant's menu. */
export function priceItems(restaurant, items = []) {
  const lines = [];
  for (const it of items) {
    const m = restaurant?.menu.find((x) => x.id === it.id || x.name === it.name);
    const qty = Math.max(1, Math.min(50, Math.floor(Number(it.qty) || 1)));
    if (m) lines.push({ id: m.id, name: m.name, qty, price: m.price, note: it.note ? String(it.note).slice(0, 140) : undefined });
    else if (it.name && Number.isFinite(it.price)) lines.push({ name: String(it.name).slice(0, 80), qty, price: it.price });
  }
  return lines;
}
