// ამონაწერების მასობრივი წაკითხვის (extract_bulk.html) ტესტი, რეესტრის იმიტაციით.
// გამოყენება: python3 tests/make_test_extracts.py <fx> && node tests/test_extract_bulk.js src <fx> <out>
const { chromium } = require("playwright");
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const EXT = path.resolve(process.argv[2]), FX = path.resolve(process.argv[3]), OUT = path.resolve(process.argv[4]);
const LIST = JSON.parse(fs.readFileSync(path.join(FX, "list.json"), "utf8"));
const listHtml = (code) => `<html><body><table>${(LIST[code] || []).map((row, index) =>
  `<tr onclick="openWindow('https://bs.napr.gov.ge/GetBlob?pid=101&amp;bid=${row.file}');" id="${index}"><td>&nbsp;რეგისტრაციის ნომერი:&nbsp;${row.regNo}</td><td>&nbsp;რეგისტრაციის თარიღი:&nbsp;${row.listDate}</td><td>1</td><td>&nbsp;ამონაწერი&nbsp;</td></tr>`).join("")}</table></body></html>`;
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.rmSync(path.join(OUT, "profile"), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(path.join(OUT, "profile"), { headless: false, acceptDownloads: true,
    args: ["--headless=new", `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
  let listRequests = 0, pdfRequests = 0;
  await ctx.route("https://abstract.reestri.gov.ge/**", (r) => { listRequests++; r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: listHtml(new URL(r.request().url()).searchParams.get("cad_code")) }); });
  await ctx.route("https://bs.napr.gov.ge/**", (r) => { pdfRequests++; r.fulfill({ status: 200, contentType: "application/pdf", body: fs.readFileSync(path.join(FX, new URL(r.request().url()).searchParams.get("bid"))) }); });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent("serviceworker");
  const id = new URL(sw.url()).host;
  const errors = [];
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e))); page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  const codes = ["01.14.03.042.412", "01.14.03.040.544", "99.99.99.999.999"];
  await page.goto(`chrome-extension://${id}/extract_bulk.html#codes=${encodeURIComponent(codes.join(","))}`);
  console.log("1) codes from link:", JSON.stringify(await page.inputValue("#codesInput")));
  await page.click("#start");
  await page.waitForFunction(() => /დასრულდა/.test(document.getElementById("progress").textContent), null, { timeout: 60000 });
  console.log("2) progress:", await page.innerText("#progress"), `| requests: list ${listRequests}, pdf ${pdfRequests}`);
  const rows = await page.locator("#rows tr").evaluateAll((trs) => trs.map((tr) => [...tr.cells].slice(0, 6).map((c) => c.innerText.trim()).join(" | ")));
  for (const row of rows) console.log("   ", row);
  console.log("3) summary:", (await page.innerText("#summary")).replace(/\n/g, " ; "));
  await page.locator("#rows details").first().evaluate((d) => { d.open = true; });
  console.log("4) text of first row:\n" + (await page.locator("#rows pre").first().innerText()));
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#downloadZip")]);
  const zipPath = path.join(OUT, "extracts.zip"); await download.saveAs(zipPath);
  console.log("5) zip:", download.suggestedFilename());
  console.log(execFileSync("unzip", ["-l", zipPath]).toString().split("\n").filter((l) => /\.(csv|json|txt|pdf)$/.test(l)).map((l) => "    " + l.trim().split(/\s+/).pop()).join("\n"));
  console.log("   testzip:", execFileSync("unzip", ["-tq", zipPath]).toString().trim());
  console.log("6) results.csv:\n" + execFileSync("unzip", ["-p", zipPath, "results.csv"]).toString());
  console.log("ERRORS:", errors.length ? errors : "none");
  await ctx.close();
})();
