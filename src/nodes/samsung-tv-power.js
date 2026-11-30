'use strict';

const { sendWol } = require('../lib/wol');

const STATE_STATUS = Object.freeze({
    on:      Object.freeze({ fill: 'green',  shape: 'dot',  text: 'on' }),
    standby: Object.freeze({ fill: 'yellow', shape: 'ring', text: 'standby' }),
    booting: Object.freeze({ fill: 'blue',   shape: 'ring', text: 'booting' }),
    offline: Object.freeze({ fill: 'red',    shape: 'ring', text: 'offline' }),
});
const STATUS_CHECKING     = Object.freeze({ fill: 'yellow', shape: 'ring', text: 'checking…' });
const STATUS_POWERING_ON  = Object.freeze({ fill: 'yellow', shape: 'ring', text: 'powering on…' });
const STATUS_POWERING_OFF = Object.freeze({ fill: 'yellow', shape: 'ring', text: 'powering off…' });
const STATUS_NO_CFG       = Object.freeze({ fill: 'red',    shape: 'ring', text: 'no TV configured' });
const STATUS_ERROR        = Object.freeze({ fill: 'red',    shape: 'dot',  text: 'error' });

const VALID_INTENTS = new Set(['on', 'off', 'toggle', 'status']);

// Poll cadence while driving the TV towards a target state.
const POLL_MS = 1000;
// Faster cadence right after a key press, when the transition is expected within seconds.
const FAST_POLL_MS = 500;
const FAST_POLL_WINDOW_MS = 10000;
// After a power action, readings pointing the other way are not trusted for this long
// (measured: Mute stays 0 for ~4 s after an off-key, standby lasts ~3 s after an on-key).
const SETTLE_MS = 8000;
// KEY_POWER is a toggle: a second press before the first took effect would undo it.
const KEY_GAP_MS = 10000;
const MAX_KEY_PRESSES = 2;
// TV just appeared in standby after being down: it may still be waking from our WoL.
const APPEAR_GRACE_MS = 2500;
// Must stay below the ~50 s DMR outage of a real power-off and above the monitor poll interval.
const MUTED_ON_WINDOW_MS = 40000;
// Extra time granted once the TV shows up on the network during power-on.
const REACHABLE_WINDOW_MS = 45000;
const OFF_WINDOW_MS = 45000;
// Consecutive identical background readings required before reporting a change.
const MONITOR_CONFIRMATIONS = 2;
const MONITOR_FIRST_TICK_MS = 10000;
const MONITOR_CONFIRM_MS = 3000;

const CANCELLED = new Error('cancelled');

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Cancellation token whose sleeps resolve immediately on cancel, so a preempted
// operation stops within one network call instead of finishing its whole wait.
function createOp() {
    const wakers = new Set();
    let rejectCancelled;
    const cancelledP = new Promise((_, reject) => { rejectCancelled = reject; });
    cancelledP.catch(() => {});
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
                if (op.cancelled) { resolve(); return; }
                const wake = () => { clearTimeout(timer); wakers.delete(wake); resolve(); };
                const timer = setTimeout(wake, ms);
                wakers.add(wake);
            }).then(op.check);
        },
    };
    return op;
}

module.exports = function (RED) {
    function SamsungTvPowerNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.configNode    = RED.nodes.getNode(config.tv);
        node.defaultAction = config.defaultAction || 'toggle';

        const parsedRetries  = parseInt(config.wakeRetries, 10);
        const wakeRetries    = Number.isFinite(parsedRetries) ? Math.max(0, parsedRetries) : 12;
        const wolIntervalMs  = Math.max(1000, (parseFloat(config.wakeRetryInterval) || 8) * 1000);
        const wakeWindowMs   = wakeRetries * wolIntervalMs;
        const parsedPoll     = parseFloat(config.pollInterval);
        const pollIntervalMs = !Number.isFinite(parsedPoll) ? 15000
            : parsedPoll > 0 ? Math.max(5, parsedPoll) * 1000 : 0;

        if (!node.configNode) {
            node.status(STATUS_NO_CFG);
            return;
        }

        const remote = node.configNode.remote;
        const log = (m) => { if (node.configNode.enableLogging) node.log(m); };

        let active      = null;  // { op, kind: 'power'|'status', wantOn: boolean|null, promise }
        let opSeq       = 0;
        let lastAction  = null;  // { on: boolean, at: ms } — last KEY_POWER sent by this node
        let lastWakeAt  = 0;     // last WoL packet sent (never counts as a power-off/on key)
        let lastKnown   = null;  // last observed state
        let reportedOn  = null;  // last on/off value sent on output 1
        let onSeenAt    = 0;     // last 'on' reading with no DMR outage since
        let closed      = false;

        function showState(state) {
            node.status(STATE_STATUS[state] || STATE_STATUS.offline);
        }

        function progress(text, start) {
            node.status({ fill: 'yellow', shape: 'ring', text: text + ' (' + Math.round((Date.now() - start) / 1000) + 's)' });
        }

        // ------------------------------------------------------------------ //
        // State detection
        // ------------------------------------------------------------------ //

        /** @returns {Promise<'on'|'standby'|'booting'|'offline'>} never rejects */
        async function probeState() {
            if (!(await remote.ping(1500))) {
                onSeenAt = 0;
                return 'offline';
            }
            const info = await remote.getInfo();
            if (info && info.powerState === 'standby') return 'standby';
            if (info && info.powerState) return 'on';

            // No PowerState field (e.g. 2018 models): REST and WebSocket also answer in
            // standby, so use UPnP mute — the TV always reports Mute=1 while in standby.
            const mute = await remote.getMute();
            if (mute === null) {
                // REST up but DMR down: TV is booting or shutting down.
                onSeenAt = 0;
                return 'booting';
            }
            const now = Date.now();
            // Mute=1 right after an 'on' reading without DMR loss in between = on and muted;
            // a real power-off always takes DMR down for ~50 s.
            if (mute === 0 || (onSeenAt && now - onSeenAt <= MUTED_ON_WINDOW_MS)) {
                onSeenAt = now;
                return 'on';
            }
            return 'standby';
        }

        async function readState(op, confirmOffline) {
            let state = await (op ? op.race(probeState()) : probeState());
            if (op) op.check();
            if (state === 'offline' && confirmOffline) {
                // A single lost TCP SYN (Wi-Fi) must not make a running TV look off.
                if (op) await op.sleep(700); else await delay(700);
                state = await (op ? op.race(probeState()) : probeState());
                if (op) op.check();
            }
            lastKnown = state;
            log('[samsung-power] state=' + state);
            return state;
        }

        // ------------------------------------------------------------------ //
        // Actions
        // ------------------------------------------------------------------ //

        async function wake(op, ctx) {
            const mac = node.configNode.mac;
            if (!mac) return false;
            let sent = false;
            try {
                await sendWol(mac);
                lastWakeAt = ctx.lastWolAt = Date.now();
                log('[samsung-power] WoL sent');
                sent = true;
            } catch (err) {
                if (!ctx.wolWarned) {
                    ctx.wolWarned = true;
                    node.warn('samsung-tv-power: Wake-on-LAN failed: ' + err.message);
                }
            }
            op.check();
            return sent;
        }

        /** @returns {Promise<boolean>} true if KEY_POWER was delivered */
        async function pressPower(op, wantOn, ctx) {
            // ctx.preconnect stays set until resolved, so dropPreconnect() can clean up if we are cancelled.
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
                        connecting.then((r) => remote.disconnect(r.ws), () => {});
                        throw err;
                    }
                    log('[samsung-power] KEY_POWER: connect failed — ' + err.message);
                    return false;
                }
            }
            try {
                op.check();
                lastAction = { on: wantOn, at: Date.now() };
                await remote.sendKey(ws, 'KEY_POWER');
                log('[samsung-power] KEY_POWER sent (target ' + (wantOn ? 'on' : 'off') + ')');
                return true;
            } catch (err) {
                if (err === CANCELLED) throw err;
                log('[samsung-power] KEY_POWER: send failed — ' + err.message);
                return false;
            } finally {
                // Samsung firmware drops the key if the socket closes too early.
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

        // A pre-opened channel is useless once the TV went down; don't let pressPower wait on it.
        function dropPreconnect(ctx) {
            if (!ctx.preconnect) return;
            ctx.preconnect.then((ws) => { if (ws) remote.disconnect(ws); });
            ctx.preconnect = null;
        }

        /**
         * Drive the TV to 'on'. WoL is preferred because it only wakes and can never
         * switch the TV off; KEY_POWER (a toggle) is used only after standby was
         * observed long enough, with a minimum gap between presses.
         */
        async function turnOn(op, state, ctx) {
            const start = Date.now();
            const notBefore = settleUntil(true);
            const hasMac = !!node.configNode.mac;
            let deadline = start + wakeWindowMs;
            let reachable = false;
            let prevState = null;
            let standbySince = 0;
            let standbyGrace = 0;
            let keyPresses = 0;
            let lastKeyAt = 0;

            if (!hasMac && state === 'offline') {
                node.warn('samsung-tv-power: no MAC configured — cannot send Wake-on-LAN, only waiting for the TV to appear');
            }

            for (;;) {
                const now = Date.now();

                if (state === 'on') {
                    if (now >= notBefore) return { ok: true, state };
                } else {
                    if (state !== 'offline' && !reachable) {
                        reachable = true;
                        deadline = Math.max(deadline, now + REACHABLE_WINDOW_MS);
                    }

                    if (state === 'standby') {
                        // WoL does nothing in (warm) standby — KEY_POWER right away.
                        if (!standbySince) {
                            standbySince = now;
                            standbyGrace = prevState === 'offline' || prevState === 'booting' ? APPEAR_GRACE_MS : 0;
                        }
                        // Open the channel during the grace period so the key goes out the moment it ends.
                        if (standbyGrace > 0 && !ctx.preconnect) ctx.preconnect = connectQuiet();
                        if (now - standbySince >= standbyGrace && now - lastKeyAt >= KEY_GAP_MS && keyPresses < MAX_KEY_PRESSES) {
                            progress('standby → KEY_POWER', start);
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
                            error: state === 'offline'
                                ? 'TV did not appear on the network within ' + Math.round((now - start) / 1000) + 's'
                                : 'TV did not turn on (state: ' + state + ')',
                        };
                    }
                }

                progress(state === 'on' ? 'confirming on'
                    : state === 'standby' ? 'waking from standby'
                    : state === 'booting' ? 'TV booting'
                    : hasMac ? 'waking (WoL)' : 'waiting for TV', start);
                await op.sleep(pollDelay());
                prevState = state;
                state = await readState(op, false);
            }
        }

        async function turnOnNoWait(op, state, ctx) {
            if (state === 'standby') await pressPower(op, true, ctx);
            return { ok: true, state, assumedOn: true };
        }

        async function turnOff(op, state, ctx) {
            const start = Date.now();
            const notBefore = settleUntil(false);
            const deadline = Math.max(start + OFF_WINDOW_MS, notBefore);
            let keyPresses = 0;
            let lastKeyAt = 0;

            for (;;) {
                const now = Date.now();
                // TV still coming up from a recent wake — wait to see where it settles.
                const lastWake = Math.max(lastWakeAt, lastAction && lastAction.on ? lastAction.at : 0);
                const wakePending = state === 'booting' && lastWake > 0 &&
                    now - lastWake < wakeWindowMs + REACHABLE_WINDOW_MS;

                if (state === 'on') {
                    if (keyPresses < MAX_KEY_PRESSES && now - lastKeyAt >= KEY_GAP_MS) {
                        progress('on → KEY_POWER', start);
                        if (await pressPower(op, false, ctx)) {
                            keyPresses++;
                            lastKeyAt = Date.now();
                        }
                    }
                } else if (now >= notBefore && !wakePending) {
                    return { ok: true, state };
                }

                if (now >= deadline) {
                    return state === 'on'
                        ? { ok: false, state, error: 'TV did not turn off' }
                        : { ok: true, state };
                }

                progress(state === 'on' ? 'waiting for off' : 'confirming off', start);
                await op.sleep(pollDelay());
                state = await readState(op, false);
            }
        }

        // ------------------------------------------------------------------ //
        // Operation runner — newest command wins, older one is cancelled
        // ------------------------------------------------------------------ //

        async function execute(entry, topic, send, done) {
            const op = entry.op;
            const ctx = { wolWarned: false, lastWolAt: 0, preconnect: null };
            try {
                op.check();
                node.status(STATUS_CHECKING);
                if (entry.kind === 'power') {
                    // Open the remote channel while the state is read, so a KEY_POWER can go out immediately.
                    ctx.preconnect = connectQuiet();
                    // WoL is harmless when the TV is already up — sending it first saves a full state read from deep standby.
                    // Skipped right after an off-key: the TV is still shutting down and the key's settle window applies.
                    if (entry.wantOn === true && Date.now() >= settleUntil(true)) await wake(op, ctx);
                }
                const state = await readState(op, entry.wantOn !== true);

                if (entry.kind === 'status') {
                    showState(state);
                    reportedOn = state === 'on';
                    send([{ payload: state === 'on', state, topic }, null]);
                    done();
                    return;
                }

                if (entry.wantOn === null) entry.wantOn = state !== 'on';
                log('[samsung-power] target=' + (entry.wantOn ? 'on' : 'off') + ', initial state=' + state);
                node.status(entry.wantOn ? STATUS_POWERING_ON : STATUS_POWERING_OFF);

                let result;
                if (!entry.wantOn) result = await turnOff(op, state, ctx);
                else if (wakeRetries === 0) result = await turnOnNoWait(op, state, ctx);
                else result = await turnOn(op, state, ctx);

                const on = result.assumedOn === true || result.state === 'on';
                reportedOn = on;
                const out = { payload: on, state: result.state, topic };

                if (result.ok) {
                    showState(result.assumedOn ? 'booting' : result.state);
                    send([out, null]);
                } else {
                    node.status({ fill: 'red', shape: 'dot', text: 'failed — ' + result.state });
                    out.error = result.error;
                    // Output 1 still carries the real state so HomeKit & co. stay in sync.
                    send([out, { payload: null, status: 'error', error: result.error, state: result.state, topic }]);
                }
                done();
            } catch (err) {
                if (err === CANCELLED) {
                    log('[samsung-power] operation superseded by a newer command');
                    done();
                    return;
                }
                node.status(STATUS_ERROR);
                send([null, { payload: null, status: 'error', error: err.message, topic }]);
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
            // Wait for the cancelled operation to unwind so two operations never talk to the TV at once.
            entry.promise = (prev ? prev.promise : Promise.resolve())
                .then(() => execute(entry, topic, send, done));
        }

        node.on('input', function (msg, send, done) {
            send = send || function () { node.send.apply(node, arguments); };
            done = done || function (err) { if (err) node.error(err, msg); };
            const topic = msg.topic;

            let intent = typeof msg.payload === 'string' ? msg.payload.trim().toLowerCase() : msg.payload;
            if (intent === true || intent === 1) intent = 'on';
            else if (intent === false || intent === 0) intent = 'off';
            else if (!VALID_INTENTS.has(intent)) intent = node.defaultAction;

            if (intent === 'status') {
                if (active) {
                    const state = lastKnown || 'offline';
                    send([{ payload: state === 'on', state, topic }, null]);
                    done();
                } else {
                    start('status', null, topic, send, done);
                }
                return;
            }

            let wantOn = intent === 'on' ? true : intent === 'off' ? false : null;
            const running = active && active.kind === 'power' && active.wantOn !== null ? active.wantOn : null;
            if (wantOn === null && running !== null) wantOn = !running;

            if (wantOn !== null && wantOn === running) {
                log('[samsung-power] already turning ' + (wantOn ? 'on' : 'off') + ', duplicate command ignored');
                done();
                return;
            }

            start('power', wantOn, topic, send, done);
        });

        // ------------------------------------------------------------------ //
        // Background monitor — reports state changes made outside this node
        // (TV remote, auto-off, power loss) on output 1.
        // ------------------------------------------------------------------ //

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
                        const on = state === 'on';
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
                                log('[samsung-power] monitor: TV is now ' + state);
                                node.send([{ payload: on, state, source: 'monitor' }, null]);
                            }
                        }
                    }
                } catch (err) {
                    log('[samsung-power] monitor error: ' + err.message);
                }
            }
            if (!closed) monitorTimer = setTimeout(monitorTick, candidateCount > 0 ? MONITOR_CONFIRM_MS : pollIntervalMs);
        }

        node.status({ fill: 'grey', shape: 'ring', text: 'idle' });
        if (pollIntervalMs > 0) {
            monitorTimer = setTimeout(monitorTick, Math.min(pollIntervalMs, MONITOR_FIRST_TICK_MS));
        }

        node.on('close', function (removed, done) {
            closed = true;
            if (monitorTimer) clearTimeout(monitorTimer);
            monitorTimer = null;
            if (active) active.op.cancel();
            done();
        });
    }

    RED.nodes.registerType('samsung-tv-power', SamsungTvPowerNode);
};
