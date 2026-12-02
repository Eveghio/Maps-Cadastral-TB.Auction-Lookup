# სატესტო ამონაწერები ამონაწერების მასობრივი წაკითხვისთვის (extract_bulk.html).
# გამოყენება: python3 tests/make_test_extracts.py <საქაღალდე>
#   წერს <კოდი>_<N>.pdf ფაილებს და list.json-ს: კოდი -> [{ file, regNo, listDate }] (რეესტრის სიის რიგით).
# ტექსტი ძველი ქართული შრიფტის მსგავსად À–å ასოებითაა (ექსთენშენი ქართულად აქცევს); ციფრები და კოდები ASCII.
import json, os, sys
from reportlab.pdfgen import canvas

OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True)
LEGACY = "აბგდევზჱთიკლმნჲოპჟრსტჳუფქღყშჩცძწჭხჴჯჰჵ"
def legacy(text): return "".join(chr(0xC0 + LEGACY.index(ch)) if ch in LEGACY else ch for ch in text)

def extract(path, code, reg_no, submitted, prepared, lines):
    c = canvas.Canvas(path, pagesize=(595, 842))
    c.setFont("Helvetica", 9)
    y = 800
    for left, right in [(legacy("ამონაწერი საჯარო რეესტრიდან"), "")] + [(f"N {reg_no} - {submitted} {prepared}", "")] + lines:
        c.drawString(40, y, left)
        if right: c.drawString(300, y, right)
        y -= 14
    c.save()

LIST = {}
def add(code, n, reg_no, list_date, submitted, prepared, lines):
    name = f"{code}_{n}.pdf"
    extract(os.path.join(OUT, name), code, reg_no, submitted, prepared, lines)
    LIST.setdefault(code, []).append({"file": name, "regNo": reg_no, "listDate": list_date})

BUILDING = "01.14.03.040.544"
units = [BUILDING + s for s in (".01.01.092", ".01.01.109", ".02.01.118")]
# მიწა: სიაში ზემოთ მდგომი (გვიან შეტანილი) ამონაწერი უფრო ადრე მომზადდა -> ბოლო = მეორე სტრიქონი
add("01.14.03.042.412", 1, "882025000002", "05/03/2025", "05/03/2025 10:00:00", "06/03/2025 09:00:00", [(legacy("ფართობი:"), "500.00")])
add("01.14.03.042.412", 2, "882025000001", "04/03/2025", "04/03/2025 10:00:00", "07/03/2025 15:30:00", [(legacy("ფართობი:"), "520.00")])
# კორპუსი: ამონაწერში ერთეულების კოდები
add(BUILDING, 1, "882025000010", "01/05/2025", "01/05/2025 10:00:00", "02/05/2025 11:00:00",
    [(u, legacy("ბინა")) for u in units])
# ბინა 092: საკუთარი ამონაწერი კორპუსისაზე ახალია; ბინა 109: ძველია; 118: საერთოდ არ აქვს
add(units[0], 1, "882025000020", "01/09/2025", "01/09/2025 10:00:00", "02/09/2025 12:00:00", [(legacy("ბინა"), "65.30")])
add(units[1], 1, "882024000030", "01/01/2024", "01/01/2024 10:00:00", "03/01/2024 12:00:00", [(legacy("ბინა"), "48.10")])
json.dump(LIST, open(os.path.join(OUT, "list.json"), "w"), ensure_ascii=False, indent=1)
print("written", sum(len(v) for v in LIST.values()), "PDFs")
