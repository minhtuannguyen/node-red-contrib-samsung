"use strict";
var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};

// node_modules/wol/index.js
var require_wol = __commonJS({
  "node_modules/wol/index.js"(exports2, module2) {
    var net = require("net");
    var udp = require("dgram");
    function createMagicPacket(mac) {
      const MAC_REPEAT = 16;
      const MAC_LENGTH = 6;
      const PACKET_HEADER = 6;
      const parts = mac.match(/[0-9a-fA-F]{2}/g);
      if (!parts || parts.length != MAC_LENGTH)
        throw new Error(`malformed MAC address "${mac}"`);
      var buffer = Buffer.alloc(PACKET_HEADER);
      var bufMac = Buffer.from(parts.map((p) => parseInt(p, 16)));
      buffer.fill(255);
      for (var i = 0; i < MAC_REPEAT; i++) {
        buffer = Buffer.concat([buffer, bufMac]);
      }
      return buffer;
    }
    function wake(mac, options, callback) {
      options = options || {};
      if (typeof options == "function") {
        callback = options;
      }
      const { address, port } = Object.assign({
        address: "255.255.255.255",
        port: 9
      }, options);
      var magicPacket = createMagicPacket(mac);
      var socket = udp.createSocket(
        net.isIPv6(address) ? "udp6" : "udp4"
      ).on("error", function(err) {
        socket.close();
        callback && callback(err);
      }).once("listening", function() {
        socket.setBroadcast(true);
      });
      return new Promise((resolve, reject) => {
        socket.send(
          magicPacket,
          0,
          magicPacket.length,
          port,
          address,
          function(err, res) {
            let result = res == magicPacket.length;
            if (err) reject(err);
            else resolve(result);
            callback && callback(err, result);
            socket.close();
          }
        );
      });
    }
    module2.exports = {
      wake,
      createMagicPacket
    };
  }
});

// src/lib/wol.js
var require_wol2 = __commonJS({
  "src/lib/wol.js"(exports2, module2) {
    "use strict";
    var wol = require_wol();
    function sendWol2(mac, options = {}) {
      return new Promise((resolve, reject) => {
        const wolOptions = {
          address: options.address || "255.255.255.255",
          port: options.port || 9
        };
        wol.wake(mac, wolOptions, (err) => {
          if (err) {
            reject(new Error(`Wake-on-LAN failed: ${err.message || err}`));
          } else {
            resolve();
          }
        });
      });
    }
    module2.exports = { sendWol: sendWol2 };
  }
});

// src/nodes/samsung-tv-power.js
var { sendWol } = require_wol2();
var STATE_STATUS = Object.freeze({
  on: Object.freeze({ fill: "green", shape: "dot", text: "on" }),
  standby: Object.freeze({ fill: "yellow", shape: "ring", text: "standby" }),
  booting: Object.freeze({ fill: "blue", shape: "ring", text: "booting" }),
  offline: Object.freeze({ fill: "red", shape: "ring", text: "offline" })
});
var STATUS_CHECKING = Object.freeze({ fill: "yellow", shape: "ring", text: "checking\u2026" });
var STATUS_POWERING_ON = Object.freeze({ fill: "yellow", shape: "ring", text: "powering on\u2026" });
var STATUS_POWERING_OFF = Object.freeze({ fill: "yellow", shape: "ring", text: "powering off\u2026" });
var STATUS_NO_CFG = Object.freeze({ fill: "red", shape: "ring", text: "no TV configured" });
var STATUS_ERROR = Object.freeze({ fill: "red", shape: "dot", text: "error" });
var VALID_INTENTS = /* @__PURE__ */ new Set(["on", "off", "toggle", "status"]);
var POLL_MS = 1e3;
var FAST_POLL_MS = 500;
var FAST_POLL_WINDOW_MS = 1e4;
var SETTLE_MS = 8e3;
var KEY_GAP_MS = 1e4;
var MAX_KEY_PRESSES = 2;
var APPEAR_GRACE_MS = 2500;
var MUTED_ON_WINDOW_MS = 4e4;
var REACHABLE_WINDOW_MS = 45e3;
var OFF_WINDOW_MS = 45e3;
var MONITOR_CONFIRMATIONS = 2;
var MONITOR_FIRST_TICK_MS = 1e4;
var MONITOR_CONFIRM_MS = 3e3;
var CANCELLED = new Error("cancelled");
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function createOp() {
  const wakers = /* @__PURE__ */ new Set();
  let rejectCancelled;
  const cancelledP = new Promise((_, reject) => {
    rejectCancelled = reject;
  });
  cancelledP.catch(() => {
  });
  const op = {
    cancelled: false,
    cancel() {
      op.cancelled = true;
      rejectCancelled(CANCELLED);
      for (const wake of wakers) wake();
      wakers.clear();
    },
    check() {
      if (op.cancelled) throw CANCELLED;
    },
    // Rejects with CANCELLED as soon as the op is cancelled, without waiting for `promise`.
    race(promise) {
      return Promise.race([promise, cancelledP]);
    },
    sleep(ms) {
      return new Promise((resolve) => {
        if (op.cancelled) {
          resolve();
          return;
        }
        const wake = () => {
          clearTimeout(timer);
          wakers.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, ms);
        wakers.add(wake);
      }).then(op.check);
    }
  };
  return op;
}
module.exports = function(RED) {
  function SamsungTvPowerNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.configNode = RED.nodes.getNode(config.tv);
    node.defaultAction = config.defaultAction || "toggle";
    const parsedRetries = parseInt(config.wakeRetries, 10);
    const wakeRetries = Number.isFinite(parsedRetries) ? Math.max(0, parsedRetries) : 12;
    const wolIntervalMs = Math.max(1e3, (parseFloat(config.wakeRetryInterval) || 8) * 1e3);
    const wakeWindowMs = wakeRetries * wolIntervalMs;
    const parsedPoll = parseFloat(config.pollInterval);
    const pollIntervalMs = !Number.isFinite(parsedPoll) ? 15e3 : parsedPoll > 0 ? Math.max(5, parsedPoll) * 1e3 : 0;
    if (!node.configNode) {
      node.status(STATUS_NO_CFG);
      return;
    }
    const remote = node.configNode.remote;
    const log = (m) => {
      if (node.configNode.enableLogging) node.log(m);
    };
    let active = null;
    let opSeq = 0;
    let lastAction = null;
    let lastWakeAt = 0;
    let lastKnown = null;
    let reportedOn = null;
    let onSeenAt = 0;
    let closed = false;
    function showState(state) {
      node.status(STATE_STATUS[state] || STATE_STATUS.offline);
    }
    function progress(text, start2) {
      node.status({ fill: "yellow", shape: "ring", text: text + " (" + Math.round((Date.now() - start2) / 1e3) + "s)" });
    }
    async function probeState() {
      if (!await remote.ping(1500)) {
        onSeenAt = 0;
        return "offline";
      }
      const info = await remote.getInfo();
      if (info && info.powerState === "standby") return "standby";
      if (info && info.powerState) return "on";
      const mute = await remote.getMute();
      if (mute === null) {
        onSeenAt = 0;
        return "booting";
      }
      const now = Date.now();
      if (mute === 0 || onSeenAt && now - onSeenAt <= MUTED_ON_WINDOW_MS) {
        onSeenAt = now;
        return "on";
      }
      return "standby";
    }
    async function readState(op, confirmOffline) {
      let state = await (op ? op.race(probeState()) : probeState());
      if (op) op.check();
      if (state === "offline" && confirmOffline) {
        if (op) await op.sleep(700);
        else await delay(700);
        state = await (op ? op.race(probeState()) : probeState());
        if (op) op.check();
      }
      lastKnown = state;
      log("[samsung-power] state=" + state);
      return state;
    }
    async function wake(op, ctx) {
      const mac = node.configNode.mac;
      if (!mac) return false;
      let sent = false;
      try {
        await sendWol(mac);
        lastWakeAt = ctx.lastWolAt = Date.now();
        log("[samsung-power] WoL sent");
        sent = true;
      } catch (err) {
        if (!ctx.wolWarned) {
          ctx.wolWarned = true;
          node.warn("samsung-tv-power: Wake-on-LAN failed: " + err.message);
        }
      }
      op.check();
      return sent;
    }
    async function pressPower(op, wantOn, ctx) {
      let ws = ctx.preconnect ? await op.race(ctx.preconnect) : null;
      ctx.preconnect = null;
      if (ws && ws.readyState !== ws.OPEN) {
        remote.disconnect(ws);
        ws = null;
      }
      if (!ws) {
        op.check();
        const connecting = node.configNode.connect();
        try {
          ({ ws } = await op.race(connecting));
        } catch (err) {
          if (err === CANCELLED) {
            connecting.then((r) => remote.disconnect(r.ws), () => {
            });
            throw err;
          }
          log("[samsung-power] KEY_POWER: connect failed \u2014 " + err.message);
          return false;
        }
      }
      try {
        op.check();
        lastAction = { on: wantOn, at: Date.now() };
        await remote.sendKey(ws, "KEY_POWER");
        log("[samsung-power] KEY_POWER sent (target " + (wantOn ? "on" : "off") + ")");
        return true;
      } catch (err) {
        if (err === CANCELLED) throw err;
        log("[samsung-power] KEY_POWER: send failed \u2014 " + err.message);
        return false;
      } finally {
        const sock = ws;
        setTimeout(() => remote.disconnect(sock), 900);
      }
    }
    function settleUntil(wantOn) {
      return lastAction && lastAction.on !== wantOn ? lastAction.at + SETTLE_MS : 0;
    }
    function pollDelay() {
      return lastAction && Date.now() - lastAction.at < FAST_POLL_WINDOW_MS ? FAST_POLL_MS : POLL_MS;
    }
    const connectQuiet = () => node.configNode.connect().then((r) => r.ws, () => null);
    function dropPreconnect(ctx) {
      if (!ctx.preconnect) return;
      ctx.preconnect.then((ws) => {
        if (ws) remote.disconnect(ws);
      });
      ctx.preconnect = null;
    }
    async function turnOn(op, state, ctx) {
      const start2 = Date.now();
      const notBefore = settleUntil(true);
      const hasMac = !!node.configNode.mac;
      let deadline = start2 + wakeWindowMs;
      let reachable = false;
      let prevState = null;
      let standbySince = 0;
      let standbyGrace = 0;
      let keyPresses = 0;
      let lastKeyAt = 0;
      if (!hasMac && state === "offline") {
        node.warn("samsung-tv-power: no MAC configured \u2014 cannot send Wake-on-LAN, only waiting for the TV to appear");
      }
      for (; ; ) {
        const now = Date.now();
        if (state === "on") {
          if (now >= notBefore) return { ok: true, state };
        } else {
          if (state !== "offline" && !reachable) {
            reachable = true;
            deadline = Math.max(deadline, now + REACHABLE_WINDOW_MS);
          }
          if (state === "standby") {
            if (!standbySince) {
              standbySince = now;
              standbyGrace = prevState === "offline" || prevState === "booting" ? APPEAR_GRACE_MS : 0;
            }
            if (standbyGrace > 0 && !ctx.preconnect) ctx.preconnect = connectQuiet();
            if (now - standbySince >= standbyGrace && now - lastKeyAt >= KEY_GAP_MS && keyPresses < MAX_KEY_PRESSES) {
              progress("standby \u2192 KEY_POWER", start2);
              if (await pressPower(op, true, ctx)) {
                keyPresses++;
                lastKeyAt = Date.now();
              }
            }
          } else {
            standbySince = 0;
            dropPreconnect(ctx);
            if (now - ctx.lastWolAt >= wolIntervalMs) await wake(op, ctx);
          }
          if (now >= deadline) {
            return {
              ok: false,
              state,
              error: state === "offline" ? "TV did not appear on the network within " + Math.round((now - start2) / 1e3) + "s" : "TV did not turn on (state: " + state + ")"
            };
          }
        }
        progress(state === "on" ? "confirming on" : state === "standby" ? "waking from standby" : state === "booting" ? "TV booting" : hasMac ? "waking (WoL)" : "waiting for TV", start2);
        await op.sleep(pollDelay());
        prevState = state;
        state = await readState(op, false);
      }
    }
    async function turnOnNoWait(op, state, ctx) {
      if (state === "standby") await pressPower(op, true, ctx);
      return { ok: true, state, assumedOn: true };
    }
    async function turnOff(op, state, ctx) {
      const start2 = Date.now();
      const notBefore = settleUntil(false);
      const deadline = Math.max(start2 + OFF_WINDOW_MS, notBefore);
      let keyPresses = 0;
      let lastKeyAt = 0;
      for (; ; ) {
        const now = Date.now();
        const lastWake = Math.max(lastWakeAt, lastAction && lastAction.on ? lastAction.at : 0);
        const wakePending = state === "booting" && lastWake > 0 && now - lastWake < wakeWindowMs + REACHABLE_WINDOW_MS;
        if (state === "on") {
          if (keyPresses < MAX_KEY_PRESSES && now - lastKeyAt >= KEY_GAP_MS) {
            progress("on \u2192 KEY_POWER", start2);
            if (await pressPower(op, false, ctx)) {
              keyPresses++;
              lastKeyAt = Date.now();
            }
          }
        } else if (now >= notBefore && !wakePending) {
          return { ok: true, state };
        }
        if (now >= deadline) {
          return state === "on" ? { ok: false, state, error: "TV did not turn off" } : { ok: true, state };
        }
        progress(state === "on" ? "waiting for off" : "confirming off", start2);
        await op.sleep(pollDelay());
        state = await readState(op, false);
      }
    }
    async function execute(entry, topic, send, done) {
      const op = entry.op;
      const ctx = { wolWarned: false, lastWolAt: 0, preconnect: null };
      try {
        op.check();
        node.status(STATUS_CHECKING);
        if (entry.kind === "power") {
          ctx.preconnect = connectQuiet();
          if (entry.wantOn === true && Date.now() >= settleUntil(true)) await wake(op, ctx);
        }
        const state = await readState(op, entry.wantOn !== true);
        if (entry.kind === "status") {
          showState(state);
          reportedOn = state === "on";
          send([{ payload: state === "on", state, topic }, null]);
          done();
          return;
        }
        if (entry.wantOn === null) entry.wantOn = state !== "on";
        log("[samsung-power] target=" + (entry.wantOn ? "on" : "off") + ", initial state=" + state);
        node.status(entry.wantOn ? STATUS_POWERING_ON : STATUS_POWERING_OFF);
        let result;
        if (!entry.wantOn) result = await turnOff(op, state, ctx);
        else if (wakeRetries === 0) result = await turnOnNoWait(op, state, ctx);
        else result = await turnOn(op, state, ctx);
        const on = result.assumedOn === true || result.state === "on";
        reportedOn = on;
        const out = { payload: on, state: result.state, topic };
        if (result.ok) {
          showState(result.assumedOn ? "booting" : result.state);
          send([out, null]);
        } else {
          node.status({ fill: "red", shape: "dot", text: "failed \u2014 " + result.state });
          out.error = result.error;
          send([out, { payload: null, status: "error", error: result.error, state: result.state, topic }]);
        }
        done();
      } catch (err) {
        if (err === CANCELLED) {
          log("[samsung-power] operation superseded by a newer command");
          done();
          return;
        }
        node.status(STATUS_ERROR);
        send([null, { payload: null, status: "error", error: err.message, topic }]);
        done(err);
      } finally {
        dropPreconnect(ctx);
        if (active === entry) active = null;
      }
    }
    function start(kind, wantOn, topic, send, done) {
      const prev = active;
      const entry = { op: createOp(), kind, wantOn, promise: null };
      active = entry;
      opSeq++;
      if (prev) prev.op.cancel();
      entry.promise = (prev ? prev.promise : Promise.resolve()).then(() => execute(entry, topic, send, done));
    }
    node.on("input", function(msg, send, done) {
      send = send || function() {
        node.send.apply(node, arguments);
      };
      done = done || function(err) {
        if (err) node.error(err, msg);
      };
      const topic = msg.topic;
      let intent = typeof msg.payload === "string" ? msg.payload.trim().toLowerCase() : msg.payload;
      if (intent === true || intent === 1) intent = "on";
      else if (intent === false || intent === 0) intent = "off";
      else if (!VALID_INTENTS.has(intent)) intent = node.defaultAction;
      if (intent === "status") {
        if (active) {
          const state = lastKnown || "offline";
          send([{ payload: state === "on", state, topic }, null]);
          done();
        } else {
          start("status", null, topic, send, done);
        }
        return;
      }
      let wantOn = intent === "on" ? true : intent === "off" ? false : null;
      const running = active && active.kind === "power" && active.wantOn !== null ? active.wantOn : null;
      if (wantOn === null && running !== null) wantOn = !running;
      if (wantOn !== null && wantOn === running) {
        log("[samsung-power] already turning " + (wantOn ? "on" : "off") + ", duplicate command ignored");
        done();
        return;
      }
      start("power", wantOn, topic, send, done);
    });
    let monitorTimer = null;
    let candidateOn = null;
    let candidateCount = 0;
    async function monitorTick() {
      monitorTimer = null;
      if (!active) {
        const seq = opSeq;
        try {
          const state = await readState(null, true);
          if (!closed && !active && seq === opSeq) {
            showState(state);
            const on = state === "on";
            if (on === reportedOn) {
              candidateOn = null;
              candidateCount = 0;
            } else {
              candidateCount = on === candidateOn ? candidateCount + 1 : 1;
              candidateOn = on;
              if (reportedOn === null || candidateCount >= MONITOR_CONFIRMATIONS) {
                reportedOn = on;
                candidateOn = null;
                candidateCount = 0;
                log("[samsung-power] monitor: TV is now " + state);
                node.send([{ payload: on, state, source: "monitor" }, null]);
              }
            }
          }
        } catch (err) {
          log("[samsung-power] monitor error: " + err.message);
        }
      }
      if (!closed) monitorTimer = setTimeout(monitorTick, candidateCount > 0 ? MONITOR_CONFIRM_MS : pollIntervalMs);
    }
    node.status({ fill: "grey", shape: "ring", text: "idle" });
    if (pollIntervalMs > 0) {
      monitorTimer = setTimeout(monitorTick, Math.min(pollIntervalMs, MONITOR_FIRST_TICK_MS));
    }
    node.on("close", function(removed, done) {
      closed = true;
      if (monitorTimer) clearTimeout(monitorTimer);
      monitorTimer = null;
      if (active) active.op.cancel();
      done();
    });
  }
  RED.nodes.registerType("samsung-tv-power", SamsungTvPowerNode);
};
