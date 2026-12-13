const assert = require("node:assert/strict")
const { once } = require("node:events")
const { readFileSync, renameSync, writeFileSync } = require("node:fs")
const { createServer } = require("node:http")
const { join } = require("node:path")
const { pathToFileURL } = require("node:url")
const { setTimeout: delay } = require("node:timers/promises")
const { app, BrowserWindow } = require("electron")

const background = process.env.YAKITORI_TEST_BACKGROUND === "1"
const [, , host, home, out, desktop] = process.argv
assert(host && home && out && desktop)
app.setPath("userData", home)
app.setPath("sessionData", home)
app.commandLine.appendSwitch("disable-background-networking")
let phase = "startup"
function step(name) {
  phase = name
  console.log("Checking", name)
}
function fail(error) {
  console.error("Inline UI failed at", phase, error)
  app.exit(1)
}
process.on("uncaughtException", fail)
process.on("unhandledRejection", fail)
setTimeout(() => fail(Error("Experiment timed out")), 35000).unref()
async function until(read, label) {
  const deadline = performance.now() + 10000
  while (performance.now() < deadline) {
    const result = await read()
    if (result) return result
    await delay(16)
  }
  throw Error(`Timed out waiting for ${label}`)
}

// Dispatch through Chromium so input is hit-tested into subframes.
async function mouse(wc, params) {
  if (!wc.debugger.isAttached()) wc.debugger.attach()
  await wc.debugger.sendCommand("Input.dispatchMouseEvent", params)
}
async function click(wc, { x, y }) {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await mouse(wc, {
      type,
      button: "left",
      buttons: type === "mousePressed" ? 1 : 0,
      x,
      y,
      clickCount: 1,
    })
  }
}
function content(card) {
  return card.wc.mainFrame.frames.find((frame) => frame.url === "about:srcdoc")
}
function inside(card, expression) {
  return content(card).executeJavaScript(expression)
}
async function press(card, id) {
  // A new or resized subframe can report the right DOM bounds before the
  // compositor has presented them. Confirm a paint and a real hover before
  // sending a single click, with no intervening focus or pointer changes.
  await until(
    () =>
      inside(
        card,
        "Math.abs(document.body.getBoundingClientRect().height-innerHeight)<1",
      ),
    `current dimensions for ${id}`,
  )
  card.wc.focus()
  await inside(
    card,
    "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))",
  )
  await card.wc.capturePage()
  const point = await inside(
    card,
    `(() => {
    const node=document.getElementById("${id}")
    const r = node.getBoundingClientRect()
    return {x:r.left+r.width/2,y:r.top+r.height/2}
  })()`,
  )
  const offset = await card.wc.executeJavaScript(
    "document.querySelector('iframe').getBoundingClientRect().top",
  )
  const { width, height } = card.view.getBounds()
  assert(
    point.x < width && point.y + offset > 0 && point.y + offset < height,
    JSON.stringify({ id, point, offset, width, height }),
  )
  const coordinates = { x: point.x, y: point.y + offset }
  await until(async () => {
    await mouse(card.wc, { type: "mouseMoved", ...coordinates })
    return inside(
      card,
      `(() => {
      const node=document.getElementById("${id}")
      const target=node.closest("select")??node
      return target.matches(":hover")
    })()`,
    )
  }, `pointer reaches ${id}`)
  await click(card.wc, coordinates)
}

async function run() {
  await app.whenReady()
  const { registerVisualizations } = await import(
    pathToFileURL(join(desktop, "visualization.mjs")).href
  )

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    useContentSize: true,
    // The macOS runner can have a smaller work area than the test viewport.
    // CDP targets the view itself, including the 125% zoom case below.
    enableLargerThanScreen: true,
    show: false,
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
      preload: join(desktop, "preload.cjs"),
    },
  })
  const hostWC = win.webContents
  registerVisualizations(win, pathToFileURL(host).origin)
  const hostJs = (code) => hostWC.executeJavaScript(code)
  const views = new Map(),
    layouts = new Map()
  hostWC.ipc.on("yakitori:visualization-layout", (event, _id, layout) => {
    if (event.senderFrame !== hostWC.mainFrame) return
    const pane = layout.x < win.getContentBounds().width / 2 ? "main" : "side"
    layouts.set(pane, layout)
  })
  hostWC.on("console-message", (event) => {
    if (event.level === "error") console.error(event.message)
  })
  hostWC.session.webRequest.onBeforeRequest(({ url }, done) =>
    done({ cancel: !url.startsWith("file:") }),
  )
  const hits = []
  const server = createServer((req, res) => {
    hits.push(req.url)
    res.end("test")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const origin = `http://127.0.0.1:${server.address().port}`
  const paneJs = (pane, code) =>
    hostJs(`(() => {
    const root = document.getElementById("${pane}")
    const vp = root.querySelector(".conversation-transcript-viewport")
    const slot = root.querySelector(".markdown > section > div:last-child")
    const dock = root.querySelector(".conversation-dock")
    const editor = root.querySelector('[contenteditable="true"]')
    ${code}
  })()`)
  const position = (pane) => paneJs(pane, "return vp.scrollTop")
  async function align(pane, offset) {
    const y = await paneJs(
      pane,
      `const y = vp.getBoundingClientRect().top + ${offset}
      vp.scrollTop += slot.getBoundingClientRect().top - y
      return y`,
    )
    await until(
      () => Math.abs(layouts.get(pane).y - y) <= 1,
      `${pane} scroll position`,
    )
  }
  async function showSample(pane, fixture) {
    const html = readFileSync(join(__dirname, fixture), "utf8")
    const detail = {
      html,
      prototype: fixture === "prototype.html",
      stacked: fixture === "stacked.html",
    }
    await paneJs(
      pane,
      `return root.dispatchEvent(new CustomEvent("sample",{detail:${JSON.stringify(detail)}}))`,
    )
  }
  async function mount(pane, fixture = "chart.html") {
    const previous = new Set(win.contentView.children)
    await showSample(pane, fixture)
    const view = await until(
      () =>
        win.contentView.children.find((candidate) => !previous.has(candidate)),
      "mount adds one native child",
    )
    const card = {
      view,
      wc: view.webContents,
      close: () =>
        paneJs(
          pane,
          `root.querySelector('button[aria-label="停止可视化"]')?.click(); return true`,
        ),
    }
    views.set(pane, card)
    const metrics = []
    const record = (_, kind, value) => metrics.push([kind, value])
    card.wc.ipc.on("metric", record)
    await until(() => {
      if (card.wc.isDestroyed())
        throw new Error("Document closed before mounting")
      return card.view.getVisible() && content(card)
    }, `${pane} mounted`).catch(async (error) => {
      console.error("Initial layout", layouts.get(pane), metrics, {
        destroyed: card.wc.isDestroyed(),
        visible: view.getVisible(),
        frame: !card.wc.isDestroyed() && !!content(card),
        host: await paneJs(
          pane,
          "return [document.visibilityState,slot?.textContent,slot?.getBoundingClientRect().top]",
        ),
      })
      throw error
    })
    let measured
    await until(async () => {
      measured = await inside(
        card,
        `[innerWidth,document.body.getBoundingClientRect().height,document.querySelectorAll("svg polyline").length,document.querySelector("output#preview")?.innerText]`,
      )
      const [width, height, lines, output] = measured
      return (
        Math.abs(width - layouts.get(pane).width) < 2 &&
        Math.abs(height - layouts.get(pane).height) <= 1 &&
        (fixture === "chart.html" ? lines === 2 : Boolean(output))
      )
    }, `${fixture} layout`).catch((error) => {
      console.error(
        "Dimensions",
        metrics,
        measured,
        layouts.get(pane),
        card.view.getBounds(),
      )
      throw error
    })
    card.wc.ipc.removeListener("metric", record)
    return card
  }
  async function type(pane, text) {
    const point = await paneJs(
      pane,
      `const r=editor.getBoundingClientRect()
      return {x:r.left+10,y:r.top+10}`,
    )
    hostWC.focus()
    await mouse(hostWC, { type: "mouseMoved", ...point })
    await click(hostWC, point)
    await until(
      () => paneJs(pane, "return editor.contains(document.activeElement)"),
      "composer focus",
    )
    await hostWC.insertText(text)
    await until(
      () => paneJs(pane, `return editor.textContent.includes("${text}")`),
      "composer text",
    )
  }
  async function capture(name) {
    // capturePage is per WebContents. Keep layers separate with their native
    // rectangles so the screenshots never masquerade as a macOS screen grab.
    const layers = {}
    for (const [pane, card] of views) {
      if (!card.view.getVisible()) continue
      layers[pane] = card.view.getBounds()
      const image = await card.wc.capturePage()
      assert(!image.isEmpty())
      writeFileSync(join(out, `${name}-${pane}.png`), image.toPNG())
    }
    const image = await hostWC.capturePage()
    writeFileSync(join(out, `${name}-chat.png`), image.toPNG())
    writeFileSync(join(out, `${name}.json`), JSON.stringify(layers))
  }
  try {
    step("two real conversation panes")
    await win.loadFile(host)
    await until(
      () => hostJs('!!document.querySelector("#side .markdown")'),
      "conversation loaded",
    )
    win.showInactive()
    win.setContentSize(1200, 800)
    await until(
      () => hostJs("innerWidth === 1200 && innerHeight === 800"),
      "initial conversation viewport",
    )
    const main = await mount("main")
    const side = await mount("side")
    await align("main", 172)
    await align("side", 172)
    console.log(
      "Electron",
      process.versions.electron,
      "layouts",
      Object.fromEntries(layouts),
    )
    assert.notEqual(hostWC.session, main.wc.session)
    assert.notEqual(side.wc.session, main.wc.session)
    assert(!main.wc.session.isPersistent())
    step(
      "opaque origin, no desktop bridge, storage, network, navigation or popup",
    )
    const isolated = await inside(
      main,
      `(async () => {
      function denied(fn) {try {fn();return false} catch(e){return e.name==="SecurityError"}}
      const result = {
        opaque: self.origin==="null",
        parent:denied(()=>parent.document),
        storage:denied(()=>localStorage.length),
        noBridge:[typeof require,typeof process,typeof yakitoriDesktop,typeof ipcRenderer].every(x=>x==="undefined"),
        noPeer:[typeof RTCPeerConnection,typeof webkitRTCPeerConnection].every(x=>x==="undefined"),
        noPicker:[typeof showOpenFilePicker,typeof showDirectoryPicker,typeof showSaveFilePicker].every(x=>x==="undefined"),
        popup:window.open("${origin}/popup")===null,
        fetch:await fetch("${origin}/fetch",{mode:"no-cors"}).then(()=>false,()=>true),
        image:await new Promise(resolve=>{const img=new Image();img.onload=()=>resolve(false);img.onerror=()=>resolve(true);img.src="${origin}/image"}),
        file:await fetch(${JSON.stringify(hostWC.getURL())}).then(()=>false,()=>true),
      }
      result.top = denied(()=> {top.location.href="${origin}/top"})
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(["test"],"fixture.txt"))
      let received = false
      document.addEventListener("drop", () => received = true)
      result.drop = !document.body.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true,cancelable:true})) && !received

      return result
    })()`,
    )
    for (const [key, ok] of Object.entries(isolated))
      assert.equal(ok, true, key)
    console.log("Isolation", isolated)
    step("native click, resize and reading position")
    await inside(
      side,
      "document.addEventListener('click', e=>window.lastClick = [e.isTrusted,e.target.id], true);true",
    )
    await press(side, "bars")
    await until(
      () => inside(side, "document.querySelectorAll('svg rect').length===14"),
      "side bars",
    )
    assert(
      await inside(
        main,
        "document.querySelectorAll('svg polyline').length===2",
      ),
    )
    assert.deepEqual(await inside(side, "window.lastClick"), [true, "bars"])
    await capture("light")
    const original = await position("main")
    const before = layouts.get("main").height
    if (!background) {
      // Activate only for the keyboard and focus checks, once the native
      // views are loaded and the window is on screen.
      win.show()
      app.focus({ steal: true })
      win.focus()
      await until(() => win.isFocused(), "window active before keyboard test")
    }
    await press(main, "expand")
    await until(
      () => layouts.get("main").height > before,
      "height after expand",
    )
    assert.equal(await position("main"), original)
    if (background) {
      console.log(
        "Background run. Keyboard and OS focus checks require YAKITORI_TEST_BACKGROUND=0.",
      )
      await press(main, "expand")
    } else {
      step("foreground button focus and Enter")
      await until(
        () =>
          main.wc.isFocused() &&
          inside(
            main,
            'document.hasFocus() && document.activeElement.id==="expand"',
          ),
        "expanded button focus",
      )
      for (const type of ["keyDown", "keyUp"])
        await main.wc.debugger.sendCommand("Input.dispatchKeyEvent", {
          type,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          text: type === "keyDown" ? "\r" : "",
        })
    }
    await until(() => layouts.get("main").height === before, "details collapse")
    await type("main", "主聊天草稿")
    await type("side", "侧聊草稿")
    assert.equal(
      await paneJs("main", "return editor.textContent"),
      "主聊天草稿",
    )
    step("wheel in the card, top and bottom clipping")
    const other = await position("side")
    const wheel = (card, deltaY) =>
      mouse(card.wc, { type: "mouseWheel", x: 80, y: 90, deltaY, deltaX: 0 })
    // Stay on the same card throughout the gesture.
    for (const delta of [32, 48, 25, 24]) await wheel(main, delta)
    await until(
      async () => Math.abs((await position("main")) - original - 129) <= 1,
      "wheel forwarded to transcript",
    )
    const moved = await position("main")
    assert.equal(await position("side"), other)
    await wheel(main, -60)
    await until(
      async () => Math.abs((await position("main")) - moved + 60) <= 1,
      "reverse wheel",
    )
    const afterReverse = await position("main")
    await wheel(side, 60)
    await until(
      async () => Math.abs((await position("side")) - other - 60) <= 1,
      "side wheel",
    )
    assert.equal(await position("main"), afterReverse)
    console.log("Wheel delta", {
      forward: moved - original,
      reverse: afterReverse - moved,
      side: (await position("side")) - other,
    })
    await align("main", -85)
    await until(
      () =>
        main.wc.executeJavaScript(
          "Math.abs(document.querySelector('iframe').getBoundingClientRect().top+85)<2",
        ),
      "top clip offset",
    )
    assert.equal(
      main.view.getBounds().y,
      Math.ceil(await paneJs("main", "return vp.getBoundingClientRect().top")),
    )
    if (!background && !win.isFocused()) {
      app.focus({ steal: true })
      win.focus()
      await until(() => win.isFocused(), "window active before focus handoff")
    }
    await press(main, "expand")
    await until(
      () => layouts.get("main").height > before,
      "click after top clip",
    )
    if (!background) assert(main.wc.isFocused(), "clipped chart has focus")
    await align("main", -layouts.get("main").height - 20)
    assert(!main.view.getVisible())
    assert(!main.wc.isFocused())
    if (!background) {
      await until(
        () =>
          hostWC.isFocused() &&
          paneJs("main", "return document.activeElement === vp"),
        "focus returned to the main transcript",
      )
      assert(!main.view.getVisible(), "restoring focus must not scroll back")
    }
    await align("main", -85)
    await align("side", 395)
    const bottom = side.view.getBounds()
    assert(bottom.height < layouts.get("side").height && bottom.height > 0)
    assert(
      bottom.y + bottom.height <=
        (await paneJs(
          "side",
          "return Math.min(dock.getBoundingClientRect().top,root.querySelector('.conversation-jump').getBoundingClientRect().top)",
        )),
    )
    await capture("clipped")
    await type("side", "仍能编辑")
    await align("main", 110)
    await align("side", 110)
    await press(main, "expand")
    await until(
      () => layouts.get("main").height === before,
      "restore after hiding",
    )
    step("overlays, dark theme and narrower panes")
    await hostJs(`{const m=document.body.appendChild(document.createElement("div"))
      m.setAttribute("role","menu");m.style="position:fixed;right:55px;top:200px;width:200px;height:100px";true}`)
    await until(
      () => main.view.getVisible() && !side.view.getVisible(),
      "only the intersecting menu yields its view",
    )
    await hostJs(`document.querySelector('[role="menu"]').remove()`)
    await until(() => side.view.getVisible(), "menu dismissal")
    await hostJs(
      `{const d=document.body.appendChild(document.createElement("dialog"));d.textContent="遮挡检查";d.style="width:95vw;height:80vh";d.showModal()}`,
    )
    await until(
      () => !main.view.getVisible() && !side.view.getVisible(),
      "modal hides both cards",
    )
    await hostJs(
      `document.querySelector("dialog").remove();document.documentElement.classList.add("dark")`,
    )
    const oldWidth = main.view.getBounds().width
    win.setContentSize(1000, 800)
    await until(
      () =>
        main.view.getVisible() &&
        side.view.getVisible() &&
        main.view.getBounds().width < oldWidth,
      "resized cards",
    )
    await align("main", 162)
    await align("side", 162)
    for (const card of [main, side]) {
      await until(
        () =>
          inside(
            card,
            `document.documentElement.classList.contains("dark") && Math.abs(innerWidth-${card.view.getBounds().width})<=2`,
          ),
        "dark card dimensions",
      )
      assert(
        await inside(card, "document.documentElement.scrollWidth===innerWidth"),
      )
    }
    await capture("dark")
    step("blocked child navigation and fallback")
    await inside(main, `setTimeout(()=>{location.href="${origin}/child"});true`)
    await until(
      () =>
        main.wc.isDestroyed() &&
        paneJs("main", "return slot.textContent.includes('可视化暂不可用')"),
      "blocked subframe yields to text",
    )
    views.delete("main")
    await checkFailure({
      views,
      main: await mount("main"),
      side,
      type,
      mount,
      paneJs,
      hostWC,
    })
    step("nested frames cannot stay in the document")
    const fresh = views.get("main")
    await inside(
      fresh,
      'setTimeout(()=>document.body.append(document.createElement("iframe")));true',
    )
    await until(() => fresh.wc.isDestroyed(), "nested frame shutdown")
    views.delete("main")
    step("two selectors drive 15 independent conversation previews")
    win.setContentSize(1200, 800)
    await hostJs('document.documentElement.classList.remove("dark")')
    const prototype = await mount("main", "prototype.html")
    await align("main", 100)
    const outputs = new Set()
    const change = (id, value) =>
      inside(
        prototype,
        `(() => {
      const select = document.querySelector("select#${id}")
      select.value = "${value}"
      select.dispatchEvent(new Event("change", {bubbles:true}))
      return document.querySelector("output#preview").innerText.trim()
    })()`,
      )
    const initial = await inside(
      prototype,
      'document.querySelector("output#preview").innerText.trim()',
    )
    let previous
    for (const sample of ["responses", "messages", "chat", "image", "engine"]) {
      const selected = await change("sample", sample)
      if (previous) assert.notEqual(selected, previous, "sample-only change")
      for (const phase of ["stream", "done", "reload"]) {
        const output = await change("phase", phase)
        assert(output)
        if (!previous) assert.equal(output, initial)
        outputs.add(output)
        previous = output
        if (
          (sample === "responses" && phase === "stream") ||
          (sample === "image" && phase === "reload")
        ) {
          await until(async () => {
            const [height, viewport] = await inside(
              prototype,
              "[document.body.getBoundingClientRect().height, innerHeight]",
            )
            return (
              Math.abs(prototype.view.getBounds().height - height) <= 2 &&
              Math.abs(height - viewport) < 1
            )
          }, "unclipped preview")
          // The out-of-process frame submits its surface after the view's
          // bounds have changed. Wait for a paint at its new height.
          await inside(
            prototype,
            "new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))",
          )
          await capture(`prototype-${sample}-${phase}`)
        }
      }
    }
    assert.equal(outputs.size, 15)
    console.log("Distinct conversation previews", outputs.size)
    step(
      "only native edits offer a removable selection in the correct composer",
    )
    const hasSelection = (pane) =>
      paneJs(
        pane,
        "return !!dock.querySelector('[aria-label=\"交互卡片中的选择\"]')",
      )
    assert.equal(await hasSelection("main"), false)
    // Expose the same select as a list so Chromium can click an option
    // without a system popup, including on a background CI desktop.
    await inside(
      prototype,
      `(() => {
      const select = document.querySelector("#sample")
      select.size=select.length
      select.style.height="148px"
      select.options[3].id="gemini"
    })()`,
    )
    await press(prototype, "gemini")
    await until(
      () =>
        paneJs(
          "main",
          'return dock.textContent.includes("Gemini") && dock.textContent.includes("重新打开")',
        ),
      "selected labels reach composer",
    )
    await inside(
      prototype,
      'document.querySelector("#sample").removeAttribute("size"); document.querySelector("#sample").style.removeProperty("height"); true',
    )
    assert(await hasSelection("main"))
    assert.equal(await hasSelection("side"), false)
    await align("main", 76)
    await press(prototype, "toggle")
    await until(
      () => paneJs("main", "return Number(root.dataset.savedRevision)>=2"),
      "private details saved",
    )
    step("a local scroller keeps the transcript steady until its boundary")
    const positionBefore = await position("main")
    const point = await inside(
      prototype,
      `(() => {
      const box = document.getElementById("steps").getBoundingClientRect()
      return {x:box.left+box.width/2,y:box.top+box.height/2}
    })()`,
    )
    const localWheel = () =>
      mouse(prototype.wc, {
        type: "mouseWheel",
        ...point,
        deltaX: 0,
        deltaY: 80,
      })
    await localWheel()
    await until(
      () => paneJs("main", "return Number(root.dataset.savedRevision)>=3"),
      "nested scroll saved",
    )
    const innerPosition = await inside(
      prototype,
      'document.querySelector("#steps").scrollTop',
    )
    assert(innerPosition > 0)
    assert.equal(await position("main"), positionBefore)
    assert(
      await paneJs(
        "main",
        'return !dock.textContent.includes("标记最高点") && dock.textContent.includes("Gemini")',
      ),
    )
    await capture("selection")
    await localWheel()
    await until(
      async () => Math.abs((await position("main")) - positionBefore - 80) < 2,
      "scroll handed back at bottom",
    )
    await paneJs(
      "main",
      "dock.querySelector('button[aria-label^=\"移除「\"]').click();return true",
    )
    await until(async () => !(await hasSelection("main")), "selection removed")
    await prototype.close()
    await until(() => prototype.wc.isDestroyed(), "previous card released")
    const previousViews = new Set(win.contentView.children)
    await paneJs(
      "main",
      "root.querySelector('button[aria-label=\"重新运行可视化\"]').click(); return true",
    )
    const view = await until(
      () =>
        win.contentView.children.find(
          (candidate) => !previousViews.has(candidate),
        ),
      "restart card",
    )
    const restored = { view, wc: view.webContents, close: prototype.close }
    views.set("main", restored)
    await until(
      () =>
        content(restored) &&
        inside(
          restored,
          `
      document.querySelector("#sample")?.value==="image" &&
      document.querySelector("#phase")?.value==="reload" &&
      document.querySelector("#activity")?.open &&
      document.querySelector("#steps")?.scrollTop===${innerPosition} &&
      document.querySelector("output").innerText.includes("图")
    `,
        ),
      "recreated card restores both controls, preview and details",
    )
    assert.equal(await hasSelection("main"), false)
    await checkCharts({
      views,
      mount,
      showSample,
      align,
      capture,
      paneJs,
      hostJs,
      win,
    })
    assert.deepEqual(hits, [])
    console.log("Loopback requests", hits.length)
  } finally {
    for (const { close } of views.values()) await close()
    server.close()
    win.destroy()
  }
}

async function checkCharts({
  views,
  mount,
  showSample,
  align,
  capture,
  paneJs,
  hostJs,
  win,
}) {
  step("offline stacked charts in two independent panes")
  const chart = "Chart.getChart('allocation')"
  for (const pane of ["main", "side"]) {
    const old = views.get(pane)
    assert.equal(await inside(old, "typeof Chart"), "undefined")
    await old.close()
    await mount(pane, "stacked.html")
    await align(pane, 85)
  }
  const main = views.get("main")
  const side = views.get("side")
  const read = (card) =>
    inside(
      card,
      `[${chart}.data.datasets.length, ...Array.from(document.querySelectorAll("output b"), el=>el.textContent)]`,
    )
  assert.equal(await inside(main, "Chart.version"), "4.5.1")
  assert.deepEqual(await read(main), [5, "33.3%", "41.0%"])
  await inside(
    side,
    `document.getElementById("metric").value="range";
    document.getElementById("metric").dispatchEvent(new Event("change"));true`,
  )
  assert.deepEqual(await read(side), [3, "79.9%", "100.0%"])
  assert.deepEqual(await read(main), [5, "33.3%", "41.0%"])
  const waitForChartBounds = async (card, zoom) => {
    await until(async () => {
      if (Math.abs(card.wc.getZoomFactor() - zoom) > 0.001) return false
      const [w, h, fits] = await inside(
        card,
        `[innerWidth,document.body.getBoundingClientRect().height,
         document.documentElement.scrollWidth<=innerWidth && Math.abs(${chart}.width-${chart}.canvas.parentElement.clientWidth)<2]`,
      )
      const bounds = card.view.getBounds()
      return (
        fits &&
        Math.abs(w * zoom - bounds.width) <= 2 &&
        Math.abs(h * zoom - bounds.height) <= 2
      )
    }, `unclipped chart at ${zoom}x`)
  }
  await waitForChartBounds(main, 1)
  await waitForChartBounds(side, 1)
  // Hover the first recognition bar via Chromium hit testing. Do not set
  // Chart's active elements directly, which would bypass native clipping.
  const point = await inside(
    main,
    `(() => {
    const graph=${chart}
    const p=graph.getDatasetMeta(1).data[0].getCenterPoint()
    const rect=graph.canvas.getBoundingClientRect()
    return {x:p.x+rect.x,y:p.y+rect.y}
  })()`,
  )
  await main.wc.capturePage()
  await mouse(main.wc, { type: "mouseMoved", ...point })
  await until(
    () =>
      inside(
        main,
        `${chart}.tooltip.opacity===1 && ${chart}.tooltip.body[0].lines[0].includes("首轮识别 · 91.26 秒")`,
      ),
    "stacked segment tooltip",
  )
  await capture("stacked-light")
  step("chart theme, narrow panes and zoom")
  const initial = await inside(main, `${chart}.scales.x.options.ticks.color`)
  await hostJs('document.documentElement.classList.add("dark");true')
  win.setContentSize(1080, 1000)
  win.webContents.setZoomFactor(1.25)
  for (const [pane, card] of views) {
    await until(
      () =>
        inside(
          card,
          `document.documentElement.classList.contains("dark") && ${chart}.scales.x.options.ticks.color!==${JSON.stringify(initial)}`,
        ),
      "dark chart tick colors",
    )
    await align(pane, 70)
    await waitForChartBounds(card, 1.25)
  }
  assert(await inside(side, "innerWidth < 300"))
  assert.deepEqual(await read(side), [3, "79.9%", "100.0%"])
  await capture("stacked-dark-zoom")
  step("missing packaged component falls back to a retryable message")
  await main.close()
  views.delete("main")
  const asset = join(desktop, "chart.umd.js")
  renameSync(asset, `${asset}.disabled`)
  try {
    await showSample("main", "stacked.html")
    await until(
      () =>
        paneJs(
          "main",
          `return slot?.textContent.includes("可视化暂不可用") && !!root.querySelector('button[aria-label="重新运行可视化"]')`,
        ),
      "unavailable chart fallback",
    )
    assert.deepEqual(await read(side), [3, "79.9%", "100.0%"])
  } finally {
    renameSync(`${asset}.disabled`, asset)
    win.webContents.setZoomFactor(1)
  }
}

async function checkFailure({
  views,
  main,
  side,
  type,
  mount,
  paneJs,
  hostWC,
}) {
  step("script error and fresh instance")
  await inside(main, 'setTimeout(()=>{throw Error("fixture error")});true')
  await until(
    () =>
      main.wc.isDestroyed() &&
      paneJs("main", "return slot.textContent.includes('可视化暂不可用')"),
    "script error fallback",
  )
  views.delete("main")
  const stuck = await mount("main")
  step("busy renderer, live host and sibling, isolated shutdown")
  const processes = (wc) =>
    wc.mainFrame.framesInSubtree.map((frame) => frame.osProcessId)
  const pid = content(stuck).osProcessId
  assert(pid > 0)
  const exclusive = () =>
    ![...processes(hostWC), ...processes(side.wc)].includes(pid)
  assert(exclusive())
  const signal = "fixed sample busy"
  let entered = false
  stuck.wc.on("console-message", (event) => {
    if (event.message === signal) entered = true
  })
  // Bounded busy sample outlasts the assertion window even on failure.
  await inside(
    stuck,
    `setTimeout(()=>{console.log("${signal}"); const end=performance.now()+30000;while(performance.now()<end){}},0);true`,
  )
  await until(() => entered, "busy sample entered")
  const start = performance.now()
  await type("main", "仍可输入")
  await press(side, "line")
  await until(
    () => inside(side, "document.querySelectorAll('svg polyline').length===2"),
    "other view remained usable",
  )
  assert(exclusive())
  assert.equal(content(stuck).osProcessId, pid)
  views.delete("main")
  await stuck.close()
  await until(
    () =>
      stuck.wc.isDestroyed() && !app.getAppMetrics().some((p) => p.pid === pid),
    "isolated process exit",
  )
  assert(performance.now() - start < 30000)
  console.log("Processes", {
    host: processes(hostWC),
    other: processes(side.wc),
    stopped: pid,
    elapsedMs: Math.round(performance.now() - start),
  })
  const fresh = await mount("main")
  await press(fresh, "bars")
  await until(
    () => inside(fresh, "document.querySelectorAll('svg rect').length===14"),
    "new card responds",
  )
  assert(await paneJs("main", "return editor.textContent.includes('仍可输入')"))
}

run().then(() => {
  console.log("INLINE_UI:passed")
  app.exit(0)
}, fail)
