const { test, describe, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { JSDOM, VirtualConsole } = require("jsdom");
const JsBarcode = require("jsbarcode");
const { Resvg } = require("@resvg/resvg-js");
const { PNG } = require("pngjs");
const {
  MultiFormatReader,
  DecodeHintType,
  BarcodeFormat,
  RGBLuminanceSource,
  HybridBinarizer,
  BinaryBitmap,
} = require("@zxing/library");

const APP_DIR = path.resolve(__dirname, "..");
const BASE_URL = "http://localhost:8000";

const read = (name) => fs.readFileSync(path.join(APP_DIR, name), "utf8");
const productsSource = read("products.js");
const indexHtml = read("index.html");
const scannerHtml = read("scanner.html");

// Evaluate products.js in an isolated scope and return the catalog.
function loadCatalog() {
  const sandbox = {};
  const fn = new Function("exports", `${productsSource}\nexports.products = products;`);
  fn(sandbox);
  return sandbox.products;
}
const catalog = loadCatalog();

function decodeSvg(svgMarkup) {
  const resvg = new Resvg(svgMarkup, { fitTo: { mode: "original" } });
  const png = PNG.sync.read(resvg.render().asPng());
  const luminance = new Uint8Array(png.width * png.height);
  for (let i = 0; i < png.width * png.height; i++) {
    const o = i * 4;
    luminance[i] = Math.round(
      png.data[o] * 0.299 + png.data[o + 1] * 0.587 + png.data[o + 2] * 0.114
    );
  }
  const source = new RGBLuminanceSource(luminance, png.width, png.height);
  const bitmap = new BinaryBitmap(new HybridBinarizer(source));
  const hints = new Map();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.CODE_128]);
  hints.set(DecodeHintType.TRY_HARDER, true);
  const reader = new MultiFormatReader();
  reader.setHints(hints);
  try {
    return reader.decode(bitmap).getText();
  } finally {
    reader.reset();
  }
}

function serializeSvg(dom, svg) {
  return new dom.window.XMLSerializer().serializeToString(svg);
}

function expectReplaced(source, search, replacement, label) {
  assert.ok(
    source.includes(search),
    `${label}: expected to find ${JSON.stringify(search)}`
  );
  return source.replace(search, replacement);
}

function inlineJsBarcode(html) {
  const dist = path.join(
    APP_DIR,
    "node_modules",
    "jsbarcode",
    "dist",
    "JsBarcode.all.min.js"
  );
  const code = fs.readFileSync(dist, "utf8");
  return expectReplaced(
    html,
    '<script src="https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js"></script>',
    `<script>${code}</script>`,
    "index.html JsBarcode CDN tag"
  );
}

function inlineProducts(html) {
  return expectReplaced(
    html,
    '<script src="products.js"></script>',
    `<script>${productsSource}</script>`,
    "products.js script tag"
  );
}

// jsdom has no canvas; JsBarcode only needs measureText for label width.
function stubCanvas(window) {
  window.HTMLCanvasElement.prototype.getContext = function () {
    return {
      font: "",
      measureText(text) {
        return { width: String(text).length * 8 };
      },
    };
  };
}

function loadIndex(query = "") {
  let html = inlineProducts(inlineJsBarcode(indexHtml));
  const dom = new JSDOM(html, {
    url: `${BASE_URL}/index.html${query}`,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
    beforeParse: stubCanvas,
  });
  return dom;
}

function stubScannerHtml() {
  const stub = `
<script>
window.__startCalls = [];
window.Html5QrcodeSupportedFormats = {
  CODE_128: 1, CODE_39: 2, EAN_13: 3, UPC_A: 4
};
window.Html5Qrcode = class {
  constructor(elementId) { this.elementId = elementId; }
  async start(camera, config, onSuccess, onError) {
    window.__startCalls.push({ camera, config, onSuccess, onError });
  }
  async stop() {}
  clear() {}
  async scanFile(file) {
    if (file && file.__decoded) return file.__decoded;
    throw new Error("tidak terbaca");
  }
};
</script>`;
  return expectReplaced(
    scannerHtml,
    '<script src="https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js"></script>',
    stub,
    "scanner.html html5-qrcode CDN tag"
  );
}

function loadScanner() {
  let html = inlineProducts(stubScannerHtml());
  const dom = new JSDOM(html, {
    url: `${BASE_URL}/scanner.html`,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  return dom;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const fmt = (n) => "Rp" + n.toLocaleString("id-ID");

describe("products.js catalog", () => {
  test("has five products with name, price, and image", () => {
    assert.equal(Object.keys(catalog).length, 5);
    for (const [id, p] of Object.entries(catalog)) {
      assert.equal(typeof id, "string");
      assert.equal(typeof p.name, "string");
      assert.ok(Number.isInteger(p.price) && p.price > 0, `${id} price`);
      assert.match(p.image, /^images\//, `${id} image path`);
    }
  });

  test("image files exist on disk", () => {
    for (const [id, p] of Object.entries(catalog)) {
      assert.ok(
        fs.existsSync(path.join(APP_DIR, p.image)),
        `${id}: missing ${p.image}`
      );
    }
  });
});

describe("index.html static wiring", () => {
  test("uses JsBarcode CDN, not qrcodejs", () => {
    assert.ok(indexHtml.includes("jsbarcode@3.11.6"));
    assert.ok(!indexHtml.toLowerCase().includes("qrcode.min.js"));
    assert.ok(!indexHtml.includes("new QRCode("));
  });

  test("loads shared products.js", () => {
    assert.ok(indexHtml.includes('<script src="products.js"></script>'));
  });

  test("defaults to barcode list view copy", () => {
    assert.ok(indexHtml.includes("Daftar Barcode Produk"));
  });
});

describe("index.html barcode list view", () => {
  let dom;

  test("renders one Code 128 barcode per product", () => {
    dom = loadIndex();
    const doc = dom.window.document;
    assert.equal(doc.getElementById("product-page").style.display, "none");
    assert.equal(doc.getElementById("qr-page").style.display, "block");

    const items = doc.querySelectorAll(".qr-item");
    assert.equal(items.length, Object.keys(catalog).length);

    for (const item of items) {
      const [title, price] = item.querySelectorAll("p");
      assert.ok(title.textContent.length > 0);
      assert.match(price.textContent, /^Rp/);
      const svg = item.querySelector(".qr-code svg");
      assert.ok(svg, "barcode svg present");
      assert.ok(svg.querySelector("rect"), "barcode bars present");
    }
  });

  test("every barcode decodes back to its short product id", () => {
    for (const [id, product] of Object.entries(catalog)) {
      const item = [...dom.window.document.querySelectorAll(".qr-item")].find(
        (el) => el.querySelector("p").textContent === product.name
      );
      assert.ok(item, `list item for ${product.name}`);
      const decoded = decodeSvg(serializeSvg(dom, item.querySelector("svg")));
      assert.equal(decoded, id);
      // Keep payloads short so phone cameras can focus the bars.
      assert.ok(
        decoded.length <= 12,
        `barcode payload too long: ${decoded}`
      );
    }
  });

  test("decoded barcode ids resolve through the scanner lookup", () => {
    const scanner = loadScanner();
    for (const id of Object.keys(catalog)) {
      // Scanner accepts both the raw id and a full product URL.
      const fromId = scanner.window.findProductFromText(id);
      assert.ok(fromId, `scanner resolves raw id ${id}`);
      assert.equal(fromId.name, catalog[id].name);

      const fromUrl = scanner.window.findProductFromText(
        `${BASE_URL}/index.html?id=${id}`
      );
      assert.ok(fromUrl, `scanner resolves url for ${id}`);
      assert.equal(fromUrl.name, catalog[id].name);
    }
    scanner.window.close();
  });
});

describe("index.html product view", () => {
  for (const [id, product] of Object.entries(catalog)) {
    test(`shows ${id} with original settings`, () => {
      const dom = loadIndex(`?id=${id}`);
      const doc = dom.window.document;
      assert.equal(doc.getElementById("qr-page").style.display, "none");
      assert.notEqual(doc.getElementById("product-page").style.display, "none");
      assert.equal(doc.getElementById("name").textContent, product.name);
      assert.equal(doc.getElementById("price").textContent, fmt(product.price));
      assert.equal(doc.getElementById("image").getAttribute("src"), product.image);
      assert.equal(doc.getElementById("image").getAttribute("alt"), product.name);
      dom.window.close();
    });
  }

  test("unknown id shows Indonesian fallback with back link", () => {
    const dom = loadIndex("?id=tidak-ada");
    const doc = dom.window.document;
    const page = doc.getElementById("product-page");
    assert.ok(page.textContent.includes("Produk Tidak Ditemukan"));
    assert.ok(page.textContent.includes("Barcode tidak valid"));
    const back = page.querySelector("a.back");
    assert.ok(back, "back link present");
    assert.equal(back.getAttribute("href"), "/index.html");
    dom.window.close();
  });
});

describe("scanner.html", () => {
  test("uses html5-qrcode CDN and shared catalog", () => {
    assert.ok(scannerHtml.includes("html5-qrcode@2.3.8"));
    assert.ok(scannerHtml.includes('<script src="products.js"></script>'));
    assert.ok(!scannerHtml.includes("cdnjs.cloudflare.com/ajax/libs/qrcodejs"));
    assert.ok(!scannerHtml.includes("new QRCode("));
  });

  test("starts camera with CODE128 and common retail formats", async () => {
    const dom = loadScanner();
    await flush();
    assert.equal(dom.window.__startCalls.length, 1);
    const { camera, config } = dom.window.__startCalls[0];
    assert.equal(camera.facingMode, "environment");
    const formats = config.formatsToSupport;
    const F = dom.window.Html5QrcodeSupportedFormats;
    assert.deepEqual(
      Array.from(formats),
      [F.CODE_128, F.CODE_39, F.EAN_13, F.UPC_A]
    );
    dom.window.close();
  });

  test("scan of product URL shows product card in reader", async () => {
    const dom = loadScanner();
    await flush();
    const doc = dom.window.document;
    const product = catalog["kopi-golda"];

    dom.window.__startCalls[0].onSuccess(
      `${BASE_URL}/index.html?id=kopi-golda`
    );
    await flush();

    assert.ok(doc.getElementById("product-page").classList.contains("hidden") === false);
    assert.ok(doc.getElementById("scan-page").classList.contains("hidden"));
    assert.equal(doc.getElementById("name").textContent, product.name);
    assert.equal(doc.getElementById("price").textContent, fmt(product.price));
    assert.equal(doc.getElementById("image").getAttribute("src"), product.image);
    dom.window.close();
  });

  test("scan of raw product id also resolves", async () => {
    const dom = loadScanner();
    await flush();
    dom.window.__startCalls[0].onSuccess("roti");
    await flush();
    const doc = dom.window.document;
    assert.equal(doc.getElementById("name").textContent, "Roti");
    assert.equal(doc.getElementById("price").textContent, fmt(6000));
    dom.window.close();
  });

  test("unknown code shows not-found with raw text", async () => {
    const dom = loadScanner();
    await flush();
    dom.window.__startCalls[0].onSuccess("https://contoh.com/tanpa-id");
    await flush();
    const doc = dom.window.document;
    const page = doc.getElementById("notfound-page");
    assert.ok(!page.classList.contains("hidden"));
    assert.equal(
      doc.getElementById("raw-code").textContent,
      "https://contoh.com/tanpa-id"
    );
    assert.ok(page.textContent.includes("Produk Tidak Ditemukan"));
    dom.window.close();
  });

  test("Pindai Lagi restarts the camera", async () => {
    const dom = loadScanner();
    await flush();
    dom.window.__startCalls[0].onSuccess(`${BASE_URL}/index.html?id=roti`);
    await flush();

    dom.window.document.getElementById("rescan-btn").click();
    await flush();

    assert.equal(dom.window.__startCalls.length, 2);
    const doc = dom.window.document;
    assert.ok(!doc.getElementById("scan-page").classList.contains("hidden"));
    assert.ok(doc.getElementById("product-page").classList.contains("hidden"));
    dom.window.close();
  });

  test("image upload path decodes via scanFile", async () => {
    const dom = loadScanner();
    await flush();
    await dom.window.scanFromFile({
      __decoded: `${BASE_URL}/index.html?id=pop-mie`,
    });
    await flush();
    const doc = dom.window.document;
    assert.equal(doc.getElementById("name").textContent, "Pop Mie");
    assert.equal(doc.getElementById("price").textContent, fmt(6500));
    dom.window.close();
  });

  test("unreadable image shows Indonesian error", async () => {
    const dom = loadScanner();
    await flush();
    await dom.window.scanFromFile({});
    await flush();
    const doc = dom.window.document;
    assert.ok(!doc.getElementById("scan-page").classList.contains("hidden"));
    assert.equal(
      doc.getElementById("scan-status").textContent,
      "Barcode tidak terbaca dari gambar tersebut."
    );
    dom.window.close();
  });
});

describe("CDN dependencies", () => {
  test("JsBarcode CDN reachable", async () => {
    const res = await fetch(
      "https://cdn.jsdelivr.net/npm/jsbarcode@3.11.6/dist/JsBarcode.all.min.js",
      { signal: AbortSignal.timeout(15000) }
    );
    assert.ok(res.ok, `status ${res.status}`);
  });

  test("html5-qrcode CDN reachable", async () => {
    const res = await fetch("https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js", {
      signal: AbortSignal.timeout(15000),
    });
    assert.ok(res.ok, `status ${res.status}`);
  });
});

describe("static server (documented run command)", () => {
  const PORT = 18177;
  let child = null;
  let exited = null;

  async function waitForServer() {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${BASE_URL.replace("8000", String(PORT))}/`);
        if (res.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("static server did not start");
  }

  test("python -m http.server serves all app files", async () => {
    child = spawn("python", ["-m", "http.server", String(PORT)], {
      cwd: APP_DIR,
      stdio: "ignore",
      shell: false,
    });
    exited = new Promise((resolve) => child.on("exit", resolve));
    await waitForServer();

    const origin = `${BASE_URL.replace("8000", String(PORT))}`;
    const cases = [
      ["/", "Daftar Barcode Produk"],
      ["/index.html?id=air-putih", "PENS MART"],
      ["/scanner.html", "Pemindai Barcode"],
      ["/products.js", "kopi-golda"],
      ["/images/aqua.jpg", null],
    ];
    for (const [route, needle] of cases) {
      const res = await fetch(`${origin}${route}`);
      assert.equal(res.status, 200, route);
      if (needle) {
        const body = await res.text();
        assert.ok(body.includes(needle), `${route} contains ${needle}`);
      }
    }
  });

  after(async () => {
    if (child) {
      child.kill();
      if (exited) await exited;
    }
  });
});
