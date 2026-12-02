// extracts_core.js - ამონაწერების მასობრივი წაკითხვის ბირთვი (extract_bulk.html). DOM-ზე დამოკიდებული არ არის
// (მუშაობს ექსთენშენის გვერდზე და Node 18+-ზე, ტესტებისთვის).
//
// რას აკეთებს:
//   findLatestExtract(code)      კოდის ქრონოლოგიურად ბოლო ამონაწერი (მომზადების დროით, napr_docs.js-ის წესით);
//   unitCodesOf(code, codes)     მრავალერთეულიანი მიწის ამონაწერში ჩაწერილი ერთეულების (ბინები და სხვ.) კოდები;
//   collectExtracts(codes, …)    კოდების რიგი: თითო კოდის ბოლო ამონაწერი + მისი ერთეულების ბოლო ამონაწერები;
//   textLinesFromItems(items)    PDF-ის სიტყვები (კოორდინატებით) -> სტრიქონები (ცხრილის სვეტები " | "-ით).
//
// რატომ ერთეულების საკუთარი ამონაწერიც: კორპუსის ბოლო ამონაწერი შეიძლება უფრო ძველი იყოს, ვიდრე რომელიმე ბინის
// ამონაწერი (ბინა მას შემდეგ გაიყიდა). ამიტომ თითო ერთეულზე ორივე თარიღი ინახება და ახალი იმარჯვებს.

import { readList, fetchBytes, describeDoc, groupDocs, rowsNeeded, TYPE_EXTRACT } from "./napr_docs.js";

// რეესტრი 4-ზე მეტ ერთდროულ მოთხოვნაზე ნელდება (ინსტრუქცია, ნაწ. 5) - ეს ზღვარი ყველა კოდზე ერთად მოქმედებს
export const DEFAULT_PARALLEL_REQUESTS = 4;

// ერთი მოთხოვნის ლიმიტი რიგიდან გამოსვლის შემდეგ (napr_docs.js-ის PDF-ის ლიმიტის ტოლი)
export const REQUEST_TIMEOUT_MS = 30000;

// fetch, რომელიც ერთდროულად მაქსიმუმ `limit` მოთხოვნას უშვებს (დანარჩენი რიგში ელოდება).
// napr_docs.js-ის საკუთარი ლიმიტი (signal) რიგში ლოდინსაც ითვლის, ამიტომ მას ვცვლით ჩვენით, რომელიც
// მხოლოდ მოთხოვნის გაგზავნიდან იწყება - თორემ ასობით კოდის რიგში ბოლოები "სერვერმა არ უპასუხა"-თი ჩავარდებოდა.
export function limitedFetch(limit = DEFAULT_PARALLEL_REQUESTS, fetchImpl = fetch) {
  let running = 0;
  const waiting = [];
  const release = () => { running--; if (waiting.length) waiting.shift()(); };
  return async (url, options = {}) => {
    if (running >= limit) await new Promise((resolve) => waiting.push(resolve));
    running++;
    try {
      const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      // პასუხის ტანი ჯერ კიდევ იტვირთება: ადგილი მისი წაკითხვის შემდეგ თავისუფლდება
      const body = new Uint8Array(await response.arrayBuffer());
      return { ok: response.ok, status: response.status, arrayBuffer: async () => body.buffer, text: async () => new TextDecoder().decode(body) };
    } finally { release(); }
  };
}

// საკადასტრო კოდების ნაწილების რაოდენობით მიახლოებითი ტიპი (საბოლოოს ამონაწერი წყვეტს):
//   3 ნაწილი = ხაზობრივი ნაგებობა; 4-5 = მიწა (რეგიონი / თბილისი); 7+ = ინდივიდუალური ფართი (მიწის კოდს + 3 ნაწილი)
export function propertyKindFromCode(code) {
  const parts = code.split(".").length;
  if (parts <= 3) return "linear";
  if (parts <= 5) return "land";
  return "unit";
}

// ერთეულები = ამონაწერში ჩაწერილი კოდები, რომლებიც ამ კოდით იწყება (მაგ. 01.14.03.040.544 -> 01.14.03.040.544.01.01.092)
export function unitCodesOf(code, codesInExtract) {
  return (codesInExtract || []).filter((candidate) => candidate !== code && candidate.startsWith(code + "."));
}

// კოდის ბოლო ამონაწერი. ბრუნდება:
// { status: "found" | "no_extract" | "missing", extractCount, readCount, group, info, bytes, url, prepared, preparedSource, codes[] }
//   status "no_extract": რეესტრის სიაში დოკუმენტები არის, ამონაწერი - არა; "missing": კოდი სიაში ცარიელია
// სწრაფი ვარიანტი (როგორც viewer-ში): სიის თავიდან rowsNeeded("extract", 1) = 8 ამონაწერის სტრიქონი. ბოლო ამონაწერი
// თითქმის ყოველთვის ერთ-ერთ უახლეს განცხადებაშია; სია განცხადების რიგითაა, ამიტომ 1 სტრიქონი საკმარისი არ არის.
export async function findLatestExtract(code, { fetchImpl = fetch, parallel = DEFAULT_PARALLEL_REQUESTS } = {}) {
  const allRows = await readList(code, fetchImpl);
  const extractRows = allRows.filter((row) => row.type === TYPE_EXTRACT);
  const base = { extractCount: extractRows.length, readCount: 0, group: null, info: null, bytes: null, url: "", prepared: null, preparedSource: "", codes: [] };
  if (!extractRows.length) return { ...base, status: allRows.length ? "no_extract" : "missing" };
  const rowsToRead = extractRows.slice(0, rowsNeeded("extract", 1));
  const docs = [];
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < rowsToRead.length) {
      const row = rowsToRead[nextIndex++], doc = { row };
      try { doc.bytes = await fetchBytes(row.url, fetchImpl); doc.info = await describeDoc(doc.bytes, row); }
      catch (error) { doc.info = { kind: "error", error: error.message || String(error), readable: false }; }
      docs.push(doc);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker));
  const groups = groupDocs(docs).filter((group) => group.kind !== "error");
  const errors = docs.filter((doc) => doc.info.kind === "error").map((doc) => doc.info.error);
  if (!groups.length) throw new Error(errors[0] || "ამონაწერი ვერ წავიკითხე");
  const latest = groups[0];
  const bestDoc = docs.find((doc) => doc.row === latest.best);
  // ერთეულების კოდები ჯგუფის ნებისმიერი წაკითხვადი ასლიდან (ხელმოწერილში და დაშიფრულში ტექსტი ერთია)
  const readableDoc = latest.docs.find((doc) => doc.info && doc.info.readable && doc.info.codes && doc.info.codes.length) || bestDoc;
  return { ...base, status: "found", readCount: docs.length, group: latest, info: bestDoc.info, bytes: bestDoc.bytes, url: bestDoc.row.url,
    prepared: latest.when, preparedSource: latest.whenSource, codes: (readableDoc.info && readableDoc.info.codes) || [] };
}

// კოდების რიგი ერთეულების ჩაშლით.
//   codes: მომხმარებლის კოდები (რიგით); onResult(result) იძახება თითო კოდზე, მზადყოფნისთანავე.
//   result: { code, parentCode, depth, kindFromCode, status, unitCodes[], latest (findLatestExtract-ის შედეგი), error }
//   ერთეულის კოდი, რომელიც მომხმარებელმაც ჩაწერა, ორჯერ არ იკითხება (parentCode მაშინ ცარიელია).
//   maxDepth: 1 = მიწა -> ერთეულები (ერთეულის შიგნით კიდევ ერთეულები იშვიათია, მაგრამ 2-ზეც მუშაობს).
export async function collectExtracts(codes, { onResult = () => {}, shouldStop = () => false, codeWorkers = 3, fetchImpl = fetch, expandUnits = true, maxDepth = 2 } = {}) {
  const queue = [], known = new Set();
  const add = (code, parentCode, depth) => { if (known.has(code)) return; known.add(code); queue.push({ code, parentCode, depth }); };
  for (const code of codes) add(code, "", 0);
  let nextIndex = 0, active = 0;
  const results = [];
  // რიგი იზრდება დამუშავებისას (ერთეულები ემატება), ამიტომ worker ელოდება, სანამ სხვა worker-ები ჯერ კიდევ მუშაობენ
  const worker = async () => {
    for (;;) {
      if (shouldStop()) return;
      if (nextIndex >= queue.length) {
        if (!active) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      const task = queue[nextIndex++];
      active++;
      const result = { code: task.code, parentCode: task.parentCode, depth: task.depth, kindFromCode: propertyKindFromCode(task.code), unitCodes: [], latest: null, status: "", error: "" };
      try {
        result.latest = await findLatestExtract(task.code, { fetchImpl });
        result.status = result.latest.status;
        result.unitCodes = unitCodesOf(task.code, result.latest.codes);
        if (expandUnits && task.depth < maxDepth) for (const unitCode of result.unitCodes) add(unitCode, task.code, task.depth + 1);
      } catch (error) {
        result.status = "error";
        result.error = error.message || String(error);
      }
      active--;
      results.push(result);
      onResult(result, { done: results.length, total: queue.length });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, codeWorkers) }, worker));
  return results;
}

// ---------- PDF-ის ტექსტი კოორდინატებით ----------

// ძველი ქართული შრიფტები (GeoTimes და მსგ.): ქართული ასოები ლათინური À–å ადგილასაა (viewer.js-ის იგივე ცხრილი)
const LEGACY_GEORGIAN_LETTERS = "აბგდევზჱთიკლმნჲოპჟრსტჳუფქღყშჩცძწჭხჴჯჰჵ";
export function legacyGeorgianToUnicode(text) {
  return text.replace(/[À-å]/g, (character) => LEGACY_GEORGIAN_LETTERS[character.charCodeAt(0) - 0xC0]);
}

// items: [{ text, x, y, width, height }] (y ზემოდან ქვემოთ, ერთ გვერდზე). ბრუნდება სტრიქონები ზემოდან ქვემოთ:
// ერთ სიმაღლეზე მდგომი სიტყვები ერთ სტრიქონად, დიდი ჰორიზონტალური შუალედი (ცხრილის სვეტი) = " | ".
export function textLinesFromItems(items) {
  const words = items.filter((item) => item.text && item.text.trim()).slice().sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const word of words) {
    const tolerance = Math.max(1.5, 0.45 * (word.height || 8));
    const line = lines.find((candidate) => Math.abs(candidate.y - word.y) <= tolerance);
    if (line) line.words.push(word); else lines.push({ y: word.y, words: [word] });
  }
  lines.sort((a, b) => a.y - b.y);
  return lines.map((line) => {
    line.words.sort((a, b) => a.x - b.x);
    let text = "", previousEnd = null;
    for (const word of line.words) {
      const height = word.height || 8;
      if (previousEnd !== null) {
        const gap = word.x - previousEnd;
        if (gap > 2.5 * height) text += " | ";
        else if (gap > 0.12 * height && !text.endsWith(" ") && !word.text.startsWith(" ")) text += " ";
      }
      text += word.text;
      previousEnd = word.x + (word.width || 0);
    }
    return { y: Math.round(line.y * 10) / 10, x: Math.round(line.words[0].x * 10) / 10, text: text.replace(/\s+/g, " ").trim() };
  });
}
