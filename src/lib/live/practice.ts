/**
 * The practice page: a small fake shop, mailbox and settings screen where Live
 * mode can be tried with nothing real at stake. It's also the fixture the
 * observer tests and the benchmark drive, so it deliberately has the things
 * that trip agents up: results that load after a delay, a modal dialog, a form
 * that validates, a password field and a sort dropdown.
 */

export const PRACTICE_TASKS = [
  "Find the cheapest shoes and add them to the basket",
  "Email sam@example.com saying I'll be ten minutes late",
  "Turn on deal emails and switch to the dark theme",
  "Add a rain jacket and a water bottle, then check out",
];

export const PRACTICE_SRCDOC = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Practice shop</title>
<style>
  :root { color-scheme: light dark; --bg:#f7f7f8; --card:#fff; --ink:#1b1c1f; --mute:#6b6f76; --line:#e3e4e8; --accent:#4f5bd5; }
  @media (prefers-color-scheme: dark) { :root { --bg:#16171a; --card:#1e1f23; --ink:#ececf0; --mute:#9a9ea6; --line:#2c2e33; --accent:#8c96ff; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui, sans-serif; background:var(--bg); color:var(--ink); }
  header { display:flex; align-items:center; gap:12px; flex-wrap:wrap; padding:10px 16px; border-bottom:1px solid var(--line); background:var(--card); position:sticky; top:0; }
  header b { font-size:15px; }
  .tag { font-size:11px; color:var(--mute); border:1px solid var(--line); border-radius:999px; padding:1px 8px; }
  nav { display:flex; gap:4px; margin-left:auto; }
  nav button { border:0; background:none; color:var(--mute); padding:6px 10px; border-radius:8px; font:inherit; cursor:pointer; }
  nav button[aria-selected=true] { background:var(--bg); color:var(--ink); font-weight:600; }
  #basket { font-size:13px; color:var(--mute); }
  main { max-width:760px; margin:0 auto; padding:16px; }
  h1 { font-size:20px; margin:4px 0 12px; } h2 { font-size:15px; margin:18px 0 8px; }
  label { display:block; margin:8px 0; color:var(--mute); font-size:13px; }
  input:not([type=checkbox]), select, textarea { display:block; width:100%; margin-top:4px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; background:var(--card); color:var(--ink); font:inherit; }
  input[type=checkbox] { margin-right:6px; }
  .row { display:flex; gap:10px; } .row > label { flex:1; }
  button.primary, form button, #save, #checkout, dialog button { border:1px solid var(--line); background:var(--card); color:var(--ink); padding:7px 14px; border-radius:8px; font:inherit; cursor:pointer; }
  button.primary, form button[type=submit], #placeOrder, #save, #checkout { background:var(--accent); border-color:var(--accent); color:#fff; }
  ul.list { list-style:none; padding:0; margin:8px 0; }
  ul.list li { display:flex; align-items:center; gap:10px; padding:9px 12px; background:var(--card); border:1px solid var(--line); border-radius:10px; margin-bottom:6px; }
  .name { flex:1; } .price { color:var(--mute); font-variant-numeric:tabular-nums; }
  li button { border:1px solid var(--line); background:none; color:var(--ink); border-radius:7px; padding:4px 10px; font:inherit; cursor:pointer; }
  .status { min-height:20px; color:var(--mute); }
  .error { color:#d33; }
  dialog { border:1px solid var(--line); border-radius:14px; background:var(--card); color:var(--ink); padding:18px 20px; max-width:360px; }
  dialog::backdrop { background:rgba(0,0,0,.35); }
</style>
</head>
<body>
<header>
  <b>Practice shop</b><span class="tag">Nothing here is real</span>
  <span id="basket" aria-live="polite">Basket: empty</span>
  <nav role="tablist" aria-label="Sections">
    <button role="tab" aria-selected="true" data-tab="shop">Shop</button>
    <button role="tab" aria-selected="false" data-tab="mail">Mail</button>
    <button role="tab" aria-selected="false" data-tab="settings">Settings</button>
  </nav>
</header>
<main>
  <section id="shop">
    <h1>Shop</h1>
    <div class="row">
      <label>Search products <input type="search" id="q" placeholder="Try shoes, jacket, socks"></label>
      <label>Sort by
        <select id="sort">
          <option value="relevance">Relevance</option>
          <option value="price">Price: low to high</option>
          <option value="name">Name</option>
        </select>
      </label>
    </div>
    <p id="searching" class="status" role="status"></p>
    <ul id="results" class="list" aria-label="Products"></ul>
    <button id="checkout">Checkout</button>
    <p id="order" class="status" role="status"></p>
  </section>

  <section id="mail" hidden>
    <h1>Mail</h1>
    <h2>New message</h2>
    <form id="compose" novalidate>
      <label>To <input type="email" id="to" autocomplete="off"></label>
      <label>Subject <input id="subject" autocomplete="off"></label>
      <label>Message <textarea id="body" rows="4"></textarea></label>
      <p id="mailError" class="error" role="alert"></p>
      <button type="submit">Send</button>
      <button type="button" id="discard">Discard draft</button>
    </form>
    <h2>Sent</h2>
    <ul id="sent" class="list" aria-label="Sent messages"><li>Nothing sent yet.</li></ul>
  </section>

  <section id="settings" hidden>
    <h1>Settings</h1>
    <label><input type="checkbox" id="deals"> Email me deals</label>
    <label>Theme
      <select id="theme"><option>System</option><option>Light</option><option>Dark</option></select>
    </label>
    <label>New password <input type="password" id="pw" autocomplete="new-password"></label>
    <button id="save">Save settings</button>
    <p id="saved" class="status" role="status"></p>
  </section>
</main>

<dialog id="confirm" aria-labelledby="confirmTitle">
  <h2 id="confirmTitle">Place this order?</h2>
  <p id="confirmText"></p>
  <button id="cancelOrder">Cancel</button>
  <button id="placeOrder">Place order</button>
</dialog>

</body>
</html>`;

/**
 * The shop's own script. Served pages carry it inline (PRACTICE_HTML); the
 * app's frame gets the page without it (PRACTICE_SRCDOC) and starts it with
 * startPracticeShop, because the desktop app's script policy lists hashes,
 * which switches 'unsafe-inline' off, and a srcdoc frame inherits that
 * policy: an inline script there never runs, and the shop sat empty.
 */
export const PRACTICE_SCRIPT = `(function () {
  if (window.__hsPracticeShop) return;
  window.__hsPracticeShop = true;
  var products = [
    ["Blue running shoes", 59], ["Red running shoes", 64], ["Trail shoes", 89], ["Canvas shoes", 41],
    ["Wool socks", 12], ["Rain jacket", 120], ["Fleece jacket", 72], ["Water bottle", 18],
    ["Backpack, 20 litres", 75], ["Sun hat", 22], ["Hiking boots", 140], ["Headlamp", 35]
  ];
  var basket = [];
  var $ = function (id) { return document.getElementById(id); };
  var money = function (n) { return "$" + n.toFixed(2).replace(/\\.00$/, ""); };

  function showBasket() {
    var total = basket.reduce(function (s, p) { return s + p[1]; }, 0);
    $("basket").textContent = basket.length ? "Basket: " + basket.length + " item" + (basket.length > 1 ? "s" : "") + ", " + money(total) : "Basket: empty";
  }

  var timer = 0;
  function search() {
    // Results arrive a moment later, like a real search, so an agent has to
    // wait for them rather than read the page straight after typing.
    $("searching").textContent = "Searching…";
    $("results").innerHTML = "";
    clearTimeout(timer);
    timer = setTimeout(function () {
      var q = $("q").value.trim().toLowerCase();
      var list = products.filter(function (p) { return !q || p[0].toLowerCase().indexOf(q.replace(/s$/, "")) >= 0; });
      var sort = $("sort").value;
      if (sort === "price") list = list.slice().sort(function (a, b) { return a[1] - b[1]; });
      if (sort === "name") list = list.slice().sort(function (a, b) { return a[0].localeCompare(b[0]); });
      $("searching").textContent = list.length ? list.length + " product" + (list.length > 1 ? "s" : "") : "No products match.";
      list.forEach(function (p) {
        var li = document.createElement("li");
        var name = document.createElement("span"); name.className = "name"; name.textContent = p[0];
        var price = document.createElement("span"); price.className = "price"; price.textContent = money(p[1]);
        var add = document.createElement("button");
        add.textContent = "Add to basket";
        add.setAttribute("aria-label", "Add " + p[0] + " to basket");
        add.onclick = function () { basket.push(p); showBasket(); add.textContent = "Added"; add.disabled = true; };
        li.append(name, price, add);
        $("results").appendChild(li);
      });
    }, 350);
  }
  $("q").addEventListener("input", search);
  $("sort").addEventListener("change", search);
  $("q").addEventListener("keydown", function (e) { if (e.key === "Enter") search(); });

  $("checkout").onclick = function () {
    if (!basket.length) { $("order").textContent = "Your basket is empty."; return; }
    var total = basket.reduce(function (s, p) { return s + p[1]; }, 0);
    $("confirmText").textContent = basket.length + " item" + (basket.length > 1 ? "s" : "") + " for " + money(total) + ".";
    $("confirm").showModal();
  };
  $("cancelOrder").onclick = function () { $("confirm").close(); };
  $("placeOrder").onclick = function () {
    var total = basket.reduce(function (s, p) { return s + p[1]; }, 0);
    $("confirm").close();
    $("order").textContent = "Order placed: " + basket.map(function (p) { return p[0]; }).join(", ") + " (" + money(total) + "). Pretend, of course.";
    basket = []; showBasket(); search();
  };

  $("compose").addEventListener("submit", function (e) {
    e.preventDefault();
    var to = $("to").value.trim();
    if (!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(to)) {
      $("to").setAttribute("aria-invalid", "true");
      $("mailError").textContent = "Enter an email address in To.";
      return;
    }
    $("to").removeAttribute("aria-invalid");
    $("mailError").textContent = "";
    var sent = $("sent");
    if (sent.firstElementChild && !sent.firstElementChild.dataset.msg) sent.innerHTML = "";
    var li = document.createElement("li");
    li.dataset.msg = "1";
    li.textContent = "To " + to + ": " + ($("subject").value.trim() || "(no subject)") + " — " + $("body").value.trim().slice(0, 80);
    sent.prepend(li);
    $("compose").reset();
  });
  $("discard").onclick = function () { $("compose").reset(); $("mailError").textContent = "Draft discarded."; };

  $("save").onclick = function () {
    $("saved").textContent = "Saved: deals " + ($("deals").checked ? "on" : "off") + ", " + $("theme").value + " theme.";
  };

  Array.prototype.forEach.call(document.querySelectorAll("[role=tab]"), function (tab) {
    tab.onclick = function () {
      Array.prototype.forEach.call(document.querySelectorAll("[role=tab]"), function (t) {
        var on = t === tab;
        t.setAttribute("aria-selected", on ? "true" : "false");
        $(t.dataset.tab).hidden = !on;
      });
    };
  });

  search();
})();`;

// A replacer function, so the `$`s in the script aren't read as replace patterns.
export const PRACTICE_HTML = PRACTICE_SRCDOC.replace("</body>", () => `<script>\n${PRACTICE_SCRIPT}\n</script>\n</body>`);

/**
 * Runs the shop in the app's practice frame, through the frame's own
 * Function (as the observer is), so its globals are the frame's. Safe to
 * call more than once.
 */
export function startPracticeShop(frame: HTMLIFrameElement | null): void {
  const w = frame?.contentWindow as (Window & { __hsPracticeShop?: boolean; Function: FunctionConstructor }) | null | undefined;
  if (!w?.document?.body || w.__hsPracticeShop) return;
  new w.Function(PRACTICE_SCRIPT)();
}

