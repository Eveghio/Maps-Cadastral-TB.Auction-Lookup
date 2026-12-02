// extract_bulk.js - ამონაწერების მასობრივი წაკითხვა (extract_bulk.html). ეტაპი 1: შემგროვებელი.
//
// თითო კოდზე (extracts_core.js → collectExtracts):
//   1. ქრონოლოგიურად ბოლო ამონაწერი (napr_docs.js-ის წესით: მომზადების დრო, ასლების დაჯგუფება);
//   2. ამონაწერში ჩაწერილი ერთეულების კოდები (<კოდი>.…) -> თითოეულის საკუთარი ბოლო ამონაწერი;
//   3. ერთეულზე: რომელია უფრო ახალი - ერთეულის საკუთარი ამონაწერი თუ მიწის (კორპუსის) ამონაწერი;
//   4. PDF-ის ტექსტი სიტყვების კოორდინატებით (pdf.js) -> სტრიქონები (ცხრილის სვეტები " | "-ით).
// ბოლოს: CSV და „ZIP Claude-ისთვის“ (results.csv/json, text/<კოდი>.json და .txt, pdf/<კოდი>_<განცხ.>.pdf).
// ZIP-ით იწერება ამომცნობი (ტიპი, მესაკუთრეები, ფართობი, ვალდებულებები) - ეტაპი 2.
//
// პირადი მონაცემები (მესაკუთრეები) არსად ინახება: მხოლოდ ამ ტაბის მეხსიერებაში და მომხმარებლის ჩამოტვირთულ ფაილში.

import { collectExtracts, limitedFetch, textLinesFromItems, legacyGeorgianToUnicode } from "./extracts_core.js";
import { makeZip } from "./plan_converter.js";

// საკადასტრო კოდი ტექსტში (იგივე, რაც ექსთენშენის სხვა ნაწილებში)
const CADASTRAL_CODE_PATTERN = /\d+(?:\.\d+){2,9}[ა-ჰ]?/g;
// მეხსიერება: ათასობით ამონაწერის PDF-ს ვერ შევინახავთ. ტექსტი ყველას რჩება, PDF - პირველ ამდენს
const MAX_PDFS_IN_ZIP = 1500;

// სტატუსი -> [აღწერა, ფერი]. რიგი = ჯამის ცხრილის რიგი
const STATUS_LABELS = {
  found: ["ამონაწერი წაკითხულია", "good"],
  parent_newer: ["ერთეულის საკუთარი ამონაწერი მიწის ამონაწერზე ძველია", "middle"],
  no_extract: ["რეესტრში ამონაწერი არ არის (სხვა დოკუმენტებია)", "middle"],
  missing: ["რეესტრში ამ კოდზე დოკუმენტი არ არის", "middle"],
  text_failed: ["ამონაწერის ტექსტი ვერ წავიკითხე", "bad"],
  error: ["რეესტრი არ პასუხობს / შეცდომა", "bad"]
};
const KIND_LABELS = { land: "მიწა", multi_unit: "მრავალერთეულიანი", unit: "ინდივიდუალური ფართი", linear: "ხაზობრივი ნაგებობა" };

const byId = (id) => document.getElementById(id);
const resultRows = [];         // CSV/JSON სტრიქონები
const preparedByCode = new Map(); // კოდი -> ბოლო ამონაწერის მომზადების დრო (ერთეულის შესადარებლად)
const zipFiles = new Map();    // ZIP-ის სახელი -> Uint8Array
const lastRowOfParent = new Map(); // ცხრილში ერთეულები მიწის სტრიქონის ქვემოთ ჩნდება
let pdfCount = 0;
let stopRequested = false;

// ---------- PDF-ის ტექსტი (pdf.js) ----------

let pdfJsLibrary = null;
async function loadPdfJs() {
  if (!pdfJsLibrary) {
    pdfJsLibrary = await import("./lib/pdf.mjs");
    pdfJsLibrary.GlobalWorkerOptions.workerSrc = new URL("./lib/pdf.worker.mjs", import.meta.url).href;
  }
  return pdfJsLibrary;
}

// [{ number, width, height, items: [{ text, x, y, width, height, font }] }] - y ზემოდან ქვემოთ, PDF-ის წერტილებში
async function pdfPagesWithWords(bytes) {
  const pdfjs = await loadPdfJs();
  const pdfDocument = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
  const pages = [];
  try {
    for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber++) {
      const page = await pdfDocument.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const items = [];
      for (const item of content.items) {
        if (!item.str) continue;
        const [, , c, d, x, y] = pdfjs.Util.transform(viewport.transform, item.transform);
        items.push({ text: legacyGeorgianToUnicode(item.str), x: round1(x), y: round1(y), width: round1(item.width), height: round1(Math.hypot(c, d)), font: item.fontName });
      }
      pages.push({ number: pageNumber, width: round1(viewport.width), height: round1(viewport.height), items });
    }
  } finally { pdfDocument.destroy(); }
  return pages;
}
const round1 = (value) => Math.round(value * 10) / 10;

// ---------- ერთი შედეგი ----------

const pad = (number) => String(number).padStart(2, "0");
function dateText(date, withTime) {
  if (!date) return "";
  const day = `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
  return withTime ? `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` : day;
}
const safeFileName = (text) => text.replace(/[^\w.ა-ჿ-]+/g, "_");

async function handleResult(result) {
  const latest = result.latest;
  const row = {
    cadastralCode: result.code, parentCode: result.parentCode, kindFromCode: result.kindFromCode,
    kind: result.unitCodes.length ? "multi_unit" : result.kindFromCode, unitCount: result.unitCodes.length,
    status: result.status, extractCount: latest ? latest.extractCount : "", readCount: latest ? latest.readCount : "",
    extractPrepared: "", preparedSource: "", applicationNumber: "", signed: "", encrypted: "",
    parentExtractPrepared: "", newerExtract: "", pageCount: "", lineCount: "", textName: "", pdfName: "", message: result.error || ""
  };
  if (latest && latest.status === "found") {
    const group = latest.group;
    row.extractPrepared = dateText(latest.prepared, group.whenHasTime);
    row.preparedSource = latest.preparedSource;
    row.applicationNumber = group.appNo || "";
    row.signed = latest.info.signed ? 1 : 0;
    row.encrypted = latest.info.encrypted ? 1 : 0;
    if (latest.prepared) preparedByCode.set(result.code, latest.prepared);
    // ერთეული: მიწის (კორპუსის) ამონაწერი შეიძლება ერთეულის საკუთარზე ახალი იყოს
    const parentPrepared = result.parentCode ? preparedByCode.get(result.parentCode) : null;
    if (parentPrepared) {
      row.parentExtractPrepared = dateText(parentPrepared, true);
      row.newerExtract = latest.prepared && latest.prepared >= parentPrepared ? "own" : "parent";
      if (row.newerExtract === "parent") row.status = "parent_newer";
    }
    const baseName = safeFileName(`${result.code}_${row.applicationNumber || "x"}`);
    try {
      const pages = await pdfPagesWithWords(latest.bytes);
      const lines = pages.map((page) => `=== გვერდი ${page.number} ===\n` + textLinesFromItems(page.items).map((line) => `${line.y}\t${line.x}\t${line.text}`).join("\n")).join("\n");
      row.pageCount = pages.length;
      row.lineCount = lines.split("\n").length - pages.length;
      row.textName = `text/${baseName}.txt`;
      const encoder = new TextEncoder();
      zipFiles.set(row.textName, encoder.encode(lines + "\n"));
      zipFiles.set(`text/${baseName}.json`, encoder.encode(JSON.stringify({ cadastralCode: result.code, applicationNumber: row.applicationNumber, prepared: row.extractPrepared,
        pages: pages.map((page) => ({ ...page, items: page.items.map((item) => [item.text, item.x, item.y, item.width, item.height, item.font]) })) })));
      row.linesPreview = lines;
      if (!row.lineCount) { row.status = "text_failed"; row.message = "PDF-ში ტექსტი ვერ მოიძებნა"; }
    } catch (error) {
      row.status = "text_failed";
      row.message = error.message || String(error);
    }
    if (pdfCount < MAX_PDFS_IN_ZIP) {
      row.pdfName = `pdf/${baseName}.pdf`;
      zipFiles.set(row.pdfName, latest.bytes);
      pdfCount++;
    }
    latest.bytes = null; // მეხსიერება: ბაიტები უკვე zipFiles-შია (ან არ გვჭირდება)
  }
  // ერთეულს საკუთარი ამონაწერი არ აქვს: მისი მონაცემი მხოლოდ მიწის ამონაწერშია
  if (result.parentCode && (row.status === "no_extract" || row.status === "missing") && preparedByCode.get(result.parentCode)) {
    row.parentExtractPrepared = dateText(preparedByCode.get(result.parentCode), true);
    row.newerExtract = "parent";
  }
  addRow(row);
}

function addRow(row) {
  const { linesPreview, ...csvRow } = row;
  resultRows.push(csvRow);
  const [label, tone] = STATUS_LABELS[row.status] || [row.status, ""];
  const tr = document.createElement("tr");
  const kindText = (KIND_LABELS[row.kind] || row.kind) + (row.unitCount ? ` (${row.unitCount} ერთ.)` : "");
  const extractText = row.extractPrepared ? `${row.extractPrepared}${row.applicationNumber ? " · " + row.applicationNumber : ""}` : "";
  const resultText = label + (row.newerExtract === "parent" ? `; მიწის ამონაწერი: ${row.parentExtractPrepared}` : "") + (row.message ? ` — ${row.message}` : "");
  const cells = [[row.cadastralCode, row.parentCode ? "code unit" : "code"], [kindText, ""], [extractText, ""], [row.extractCount, "number"], [resultText, tone + " message"]];
  for (const [text, className] of cells) {
    const td = document.createElement("td");
    td.textContent = text ?? "";
    if (className) td.className = className;
    tr.append(td);
  }
  const textCell = document.createElement("td");
  if (linesPreview) {
    const details = document.createElement("details"), summary = document.createElement("summary"), pre = document.createElement("pre");
    summary.textContent = `${row.lineCount} სტრ.`;
    pre.className = "lines";
    details.addEventListener("toggle", () => { if (details.open && !pre.textContent) pre.textContent = linesPreview; }, { once: false });
    details.append(summary, pre);
    textCell.append(details);
  }
  tr.append(textCell);
  // ერთეული - მიწის (ან წინა ერთეულის) სტრიქონის ქვემოთ
  const anchor = row.parentCode ? lastRowOfParent.get(row.parentCode) : null;
  if (anchor && anchor.isConnected) anchor.after(tr); else byId("rows").append(tr);
  lastRowOfParent.set(row.parentCode || row.cadastralCode, tr);
  renderSummary();
}

function renderSummary() {
  const counts = {};
  for (const row of resultRows) counts[row.status] = (counts[row.status] || 0) + 1;
  const kinds = {};
  for (const row of resultRows) kinds[row.kind] = (kinds[row.kind] || 0) + 1;
  const table = document.createElement("table");
  for (const [key, [label, tone]] of Object.entries(STATUS_LABELS)) {
    if (!counts[key]) continue;
    const tr = table.insertRow();
    tr.insertCell().textContent = label; tr.cells[0].className = tone;
    tr.insertCell().textContent = counts[key]; tr.cells[1].className = "number";
  }
  const line = document.createElement("div");
  line.textContent = "ტიპები: " + Object.entries(kinds).map(([kind, count]) => `${KIND_LABELS[kind] || kind} ${count}`).join(", ");
  byId("summary").replaceChildren(table, line);
}

// ---------- ჩამოტვირთვები ----------

const CSV_COLUMNS = ["cadastralCode", "parentCode", "kind", "kindFromCode", "unitCount", "status", "extractCount", "readCount", "extractPrepared", "preparedSource",
  "applicationNumber", "signed", "encrypted", "parentExtractPrepared", "newerExtract", "pageCount", "lineCount", "textName", "pdfName", "message"];

function csvText() {
  const cell = (value) => {
    const text = value === undefined || value === null ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return "﻿" + CSV_COLUMNS.join(",") + "\n" + resultRows.map((row) => CSV_COLUMNS.map((column) => cell(row[column])).join(",")).join("\n") + "\n";
}

function saveFile(bytesOrText, fileName, type) {
  const url = URL.createObjectURL(new Blob([bytesOrText], { type }));
  const link = document.createElement("a");
  link.href = url; link.download = fileName; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");

function downloadZip() {
  const encoder = new TextEncoder();
  const withPdfs = byId("pdfsInZip").checked;
  const files = [
    { name: "results.csv", data: encoder.encode(csvText()) },
    { name: "results.json", data: encoder.encode(JSON.stringify(resultRows, null, 1)) }
  ];
  for (const [name, data] of zipFiles) if (withPdfs || !name.startsWith("pdf/")) files.push({ name, data });
  saveFile(makeZip(files), `extracts_${stamp()}.zip`, "application/zip");
}

// ---------- გაშვება ----------

async function runAll() {
  const codes = [...new Set((byId("codesInput").value.match(CADASTRAL_CODE_PATTERN) || []))];
  if (!codes.length) { byId("progress").textContent = "კოდი ვერ ვიპოვე ტექსტში."; return; }
  stopRequested = false;
  byId("start").disabled = true; byId("stop").disabled = false;
  const startedAt = Date.now();
  const showProgress = (done, total) => {
    const seconds = (Date.now() - startedAt) / 1000;
    const left = done ? seconds / done * (total - done) : 0;
    byId("progress").textContent = `${done} / ${total} კოდი (ერთეულების ჩათვლით)` + (done && done < total ? `, დარჩა ≈ ${Math.ceil(left / 60)} წთ` : "") + (stopRequested ? " (ჩერდება…)" : "");
  };
  // pdf.js-ის ტექსტი თანმიმდევრულად (ერთი worker), რომ რეესტრის მოთხოვნებს არ შეეჯიბროს
  let textChain = Promise.resolve();
  showProgress(0, codes.length);
  await collectExtracts(codes, {
    fetchImpl: limitedFetch(),
    expandUnits: byId("expandUnits").checked,
    shouldStop: () => stopRequested,
    onResult: (result, { done, total }) => {
      textChain = textChain.then(() => handleResult(result)).catch((error) => console.warn(error));
      showProgress(done, total);
      byId("downloadZip").disabled = byId("downloadCsv").disabled = false;
    }
  });
  await textChain;
  byId("start").disabled = false; byId("stop").disabled = true;
  byId("progress").textContent = `დასრულდა: ${resultRows.length} კოდი (ერთეულების ჩათვლით), ${Math.round((Date.now() - startedAt) / 1000)} წმ.` + (stopRequested ? " შეჩერდა." : "");
}

byId("start").addEventListener("click", () => runAll().catch((error) => {
  byId("progress").textContent = "შეცდომა: " + (error.message || error);
  byId("start").disabled = false; byId("stop").disabled = true;
}));
byId("stop").addEventListener("click", () => { stopRequested = true; byId("stop").disabled = true; });
byId("downloadZip").addEventListener("click", downloadZip);
byId("downloadCsv").addEventListener("click", () => saveFile(csvText(), `extracts_${stamp()}.csv`, "text/csv"));
window.addEventListener("beforeunload", (event) => { if (byId("stop").disabled === false) event.preventDefault(); });

// კოდები ბმულიდან (#codes=...) - მაგ. popup-იდან
if (location.hash.startsWith("#codes=")) {
  const codesFromLink = decodeURIComponent(location.hash.replace(/^#codes=/, ""));
  if (codesFromLink) byId("codesInput").value = codesFromLink.split(",").join("\n");
}
