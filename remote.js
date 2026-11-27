const pair = document.querySelector('#pair');
const controls = document.querySelector('#controls');
const status = document.querySelector('#status');
const message = document.querySelector('#message');
const code = document.querySelector('#code');
let session = '';
let pairing = false;
const rememberInput = document.querySelector('#remember-tv');
const resumeButton = document.querySelector('#resume-tv');
const bridgeConnect = document.querySelector('#bridge-connect');
const bridgeResume = document.querySelector('#bridge-resume');
const codeLabel = document.querySelector('#code-label');
const regularCodeLabel = codeLabel.textContent;
let knownDevice;
let bridge;
let useBridge = false;
let bridgeSequence = 0;
let pending = false;
const waiting = [];

const encoder = new TextEncoder();

if (window.top !== window.self) {
    pair.hidden = true;
    message.textContent = 'Άνοιξε το Bunny TV σε ξεχωριστή καρτέλα.';
    throw new Error('Embedded pairing is disabled');
}

let qrCode;

function readPairingQr() {
    const qrMatch = /^#qr=([A-Za-z0-9_-]{22})$/.exec(window.location.hash);
    if (!qrMatch) return;
    qrCode = qrMatch[1];
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    if (session) setConnection('');
    resumeButton.hidden = true;
    code.value = '';
    codeLabel.textContent = 'Πενταψήφιος κωδικός από την οθόνη του Bunny TV';
    code.placeholder = '5 ψηφία';
    code.inputMode = 'numeric';
    code.maxLength = 5;
    code.pattern = '[0-9]{5}';
}

readPairingQr();
window.addEventListener('hashchange', readPairingQr);

function hex(bytes) {
    return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}

function unhex(value) {
    return Uint8Array.from(value.match(/../g), pair => parseInt(pair, 16));
}

function privateAddress([a, b]) {
    return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}

function decodeCode(text) {
    const value = text.replace(/\s/g, '');
    if (/^\d{4}$/.test(value)) {
        throw new Error('Short code');
    }
    if (/^\d{5}$/.test(value)) {
        throw new Error('Scan QR');
    }
    if (!/^[A-Za-z0-9_-]{22}$/.test(value)) {
        throw new Error('Invalid code');
    }
    const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '=='),
        character => character.charCodeAt(0));
    if (!privateAddress(bytes)) {
        throw new Error('Invalid address');
    }
    return { address: 'http://' + bytes.slice(0, 4).join('.') + ':7688', secret: bytes.slice(4) };
}

async function sign(key, text) {
    return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
}

window.addEventListener('message', event => {
    const active = bridge;
    if (!active || event.source !== active.page || event.origin !== active.address) return;
    const data = event.data;
    if (data?.kind === 'bunny-ready') {
        active.readyNow();
    } else if (data?.kind === 'bunny-response') {
        active.requests.get(data.id)?.(data);
    }
});

function openLocalBridge(address) {
    if (bridge?.address === address && !bridge.page.closed) return bridge.ready;
    const page = window.open(address + '/bridge', '_blank');
    if (!page) throw new Error('Bridge popup blocked');
    const active = { address, page, requests: new Map() };
    active.ready = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            if (bridge === active) bridge = undefined;
            reject(new Error('Bridge unavailable'));
        }, 15000);
        active.readyNow = () => {
            clearTimeout(timeout);
            resolve();
        };
    });
    bridge = active;
    return active.ready;
}

async function requestThroughBridge(path, headers, address) {
    const active = bridge;
    if (active?.address !== address || active.page.closed) throw new Error('Bridge unavailable');
    await active.ready;
    const id = ++bridgeSequence;
    const { status, body } = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            active.requests.delete(id);
            reject(new Error('Bridge unavailable'));
        }, path === '/api/command' ? 2000 : 5500);
        active.requests.set(id, data => {
            clearTimeout(timeout);
            active.requests.delete(id);
            resolve(data);
        });
        active.page.postMessage({ kind: 'bunny-request', id, path, headers }, address);
    });
    if (status !== 200 && status !== 204) {
        const error = new Error(status ? 'Remote request failed' : 'Bridge unavailable');
        error.status = status;
        throw error;
    }
    return body;
}

async function request(path, headers, address) {
    if (useBridge) return requestThroughBridge(path, headers, address);
    const response = await fetch(address + path, {
        method: 'POST',
        headers,
        mode: 'cors',
        cache: 'no-store',
        redirect: 'error',
        targetAddressSpace: 'local',
        signal: AbortSignal.timeout(path === '/api/command' ? 1200 : 5000)
    });
    if (!response.ok) {
        const error = new Error('Remote request failed');
        error.status = response.status;
        throw error;
    }
    return response.status === 204 ? null : response.json();
}

function deviceStorage(mode, operation) {
    return new Promise((resolve, reject) => {
        const opening = indexedDB.open('bunny-tv-device', 1);
        opening.onupgradeneeded = () => opening.result.createObjectStore('devices');
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
            const database = opening.result;
            const transaction = database.transaction('devices', mode);
            const request = operation(transaction.objectStore('devices'));
            transaction.oncomplete = () => { database.close(); resolve(request.result); };
            transaction.onerror = () => { database.close(); reject(transaction.error); };
            transaction.onabort = () => { database.close(); reject(transaction.error); };
        };
    });
}

const storedDevice = {
    load: () => deviceStorage('readonly', store => store.get('tv')),
    save: value => deviceStorage('readwrite', store => store.put(value, 'tv')),
    remove: () => deviceStorage('readwrite', store => store.delete('tv'))
};

async function reportFailure(error) {
    if (error.message === 'Bridge popup blocked') {
        message.textContent = 'Ο Safari δεν άνοιξε τη δεύτερη καρτέλα. Επίτρεψε τα αναδυόμενα παράθυρα για τη σελίδα και πάτησε ξανά Σύνδεση.';
        return;
    }
    if (error.message === 'Bridge unavailable') {
        message.textContent = 'Δεν άνοιξε η τοπική σύνδεση. Έλεγξε ότι η TV έχει το τελευταίο Bunny TV και ότι η TV και το κινητό είναι στο ίδιο Wi‑Fi.';
        return;
    }
    if (error.message === 'Short code') {
        message.textContent = 'Ο τετραψήφιος κωδικός είναι για το FileOne. Στο Bunny TV άνοιξε Χειριστήριο → QR και 5 ψηφία.';
        return;
    }
    if (error.message === 'Scan QR') {
        message.textContent = 'Σκάναρε πρώτα το QR από την TV. Στη σελίδα που ανοίγει βάλε τον πενταψήφιο κωδικό.';
        return;
    }
    if (error.message === 'Invalid PIN') {
        message.textContent = 'Βάλε τα 5 ψηφία που δείχνει το Bunny TV.';
        return;
    }
    if (error.message === 'Invalid code' || error.message === 'Invalid address') {
        message.textContent = 'Αντέγραψε ακριβώς τον κωδικό Bunny TV από την οθόνη της TV. Τα κεφαλαία και πεζά έχουν σημασία.';
        return;
    }
    if (error.status === 401 || error.status === 410) {
        message.textContent = qrCode
            ? 'Η TV απάντησε. Έλεγξε τα 5 ψηφία ή σκάναρε νέο QR από το Bunny TV.'
            : 'Η TV απάντησε, αλλά ο κωδικός δεν ισχύει πια. Στην TV άνοιξε Χειριστήριο για νέα σύζευξη.';
        return;
    }
    try {
        const permission = await navigator.permissions.query({ name: 'local-network' });
        if (permission.state === 'denied') {
            message.textContent = 'Ο Chrome έχει αποκλείσει το τοπικό δίκτυο για αυτή τη σελίδα. Άνοιξε τις άδειες του ιστότοπου και επίτρεψε το Τοπικό δίκτυο.';
            return;
        }
    } catch {
    }
    bridgeConnect.hidden = false;
    bridgeResume.hidden = !knownDevice || Boolean(qrCode);
    message.textContent = 'Δεν απάντησε η TV από αυτή την καρτέλα. Έλεγξε το Wi‑Fi. Αν ο browser μπλοκάρει την τοπική σύνδεση, μπορείς να ανοίξεις τοπική καρτέλα.';
}

async function verifyReply(key, nonce, result) {
    if (!/^[a-f0-9]{32}$/.test(result?.session) || !/^[a-f0-9]{64}$/.test(result?.proof)
            || !await crypto.subtle.verify('HMAC', key, unhex(result.proof),
                encoder.encode('confirm:' + nonce + ':' + result.session))) {
        throw new Error('TV proof invalid');
    }
}

function checkedAddress(address) {
    if (!/^http:\/\/(?:\d{1,3}\.){3}\d{1,3}:7688$/.test(address ?? '')) {
        throw new Error('Invalid address');
    }
    const network = address.slice(7).split(':')[0].split('.').map(Number);
    if (network.some(part => part > 255) || !privateAddress(network)) {
        throw new Error('Invalid address');
    }
    return address;
}

async function resumeDevice(saved) {
    const address = checkedAddress(saved.address);
    const { key } = saved;
    const challenge = await request('/api/challenge', {}, address);
    if (!/^[a-f0-9]{32}$/.test(challenge?.nonce)) {
        throw new Error('TV challenge invalid');
    }
    const nonce = challenge.nonce;
    const result = await request('/api/resume', {
        'X-NewTV-Nonce': nonce,
        'X-NewTV-Proof': await sign(key, 'resume:' + nonce)
    }, address);
    await verifyReply(key, nonce, result);
    return { address, key, id: result.session, sequence: 0 };
}

async function connect(rawCode, remember) {
    const { address, secret } = decodeCode(qrCode || rawCode);
    const algorithm = { name: 'HMAC', hash: 'SHA-256' };
    let material = secret;
    if (qrCode) {
        if (!/^[0-9]{5}$/.test(rawCode)) throw new Error('Invalid PIN');
        const qrKey = await crypto.subtle.importKey('raw', secret, algorithm, false, ['sign']);
        material = unhex((await sign(qrKey, 'bunny-qr-pin:' + rawCode)).slice(0, 24));
    }
    const key = await crypto.subtle.importKey('raw', material, algorithm,
        false, ['sign', 'verify']);
    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    const exchange = async saved => request('/api/pair', {
        'X-NewTV-Nonce': nonce,
        'X-NewTV-Proof': await sign(key, 'pair:' + nonce + (saved ? ':remember' : '')),
        ...(saved ? { 'X-NewTV-Remember': '1' } : {})
    }, address);
    let result;
    try {
        result = await exchange(remember);
    } catch (error) {
        if (qrCode || !remember || error.status !== 401) throw error;
        result = await exchange(false);
    }
    await verifyReply(key, nonce, result);
    if (remember && result.remembered) {
        const material = unhex(await sign(key, 'remember:' + nonce + ':' + result.session));
        const savedKey = await crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' },
            false, ['sign', 'verify']);
        knownDevice = { address, key: savedKey };
        await storedDevice.save(knownDevice).catch(() => {});
    }
    return { address, key, id: result.session, sequence: 0 };
}

async function command(path, action, token) {
    const sequence = String(++token.sequence);
    const data = 'command:' + token.id + ':' + sequence + ':' + action;
    return request(path, {
        'X-NewTV-Action': action,
        'X-NewTV-Session': token.id,
        'X-NewTV-Sequence': sequence,
        'X-NewTV-Proof': await sign(token.key, data)
    }, token.address);
}

function setConnection(token) {
    waiting.length = 0;
    session = token;
    const connected = Boolean(token);
    pair.hidden = connected;
    controls.hidden = !connected;
    status.dataset.connected = String(connected);
    status.textContent = connected ? 'Συνδεδεμένο' : 'Εκτός σύνδεσης';
    if (connected) {
        qrCode = undefined;
        code.removeAttribute('pattern');
        code.inputMode = 'text';
        code.maxLength = 28;
        code.placeholder = 'Κωδικός 22 χαρακτήρων';
        codeLabel.textContent = regularCodeLabel;
        bridgeConnect.hidden = true;
        bridgeResume.hidden = true;
        resumeButton.hidden = !knownDevice;
        document.querySelector('#brand-intro').hidden = true;
    }
}

pair.addEventListener('submit', async event => {
    event.preventDefault();
    if (pairing) return;
    pairing = true;
    const submit = pair.querySelector('button[type="submit"]');
    submit.disabled = true;
    bridgeConnect.disabled = true;
    message.textContent = '';
    try {
        const suppliedCode = code.value;
        useBridge = event.submitter === bridgeConnect;
        if (useBridge) {
            const { address } = decodeCode(qrCode || suppliedCode);
            message.textContent = 'Άφησε τη νέα καρτέλα ανοιχτή και γύρνα εδώ για το χειριστήριο.';
            await openLocalBridge(address);
        }
        const paired = await connect(suppliedCode, rememberInput.checked);
        code.value = '';
        message.textContent = '';
        setConnection(paired);
    } catch (error) {
        await reportFailure(error);
    } finally {
        pairing = false;
        submit.disabled = false;
        bridgeConnect.disabled = false;
    }
});

async function reconnect(automatic = false, withBridge = false) {
    if (session || pairing) return;
    pairing = true;
    const submit = pair.querySelector('button[type="submit"]');
    submit.disabled = true;
    resumeButton.disabled = true;
    bridgeResume.disabled = true;
    try {
        const saved = knownDevice || await storedDevice.load();
        if (!saved || qrCode) return;
        knownDevice = saved;
        resumeButton.hidden = false;
        useBridge = withBridge || (automatic && bridge?.address === saved.address && !bridge.page.closed);
        if (useBridge) {
            message.textContent = 'Άφησε τη νέα καρτέλα ανοιχτή και γύρνα εδώ για το χειριστήριο.';
            await openLocalBridge(checkedAddress(saved.address));
        }
        const connected = await resumeDevice(saved);
        if (qrCode) return;
        setConnection(connected);
        message.textContent = '';
    } catch (error) {
        if (qrCode) return;
        if (!automatic) {
            await reportFailure(error);
        } else {
            message.textContent = 'Άνοιξε το Bunny TV στην TV και πάτησε Σύνδεση με τη γνωστή TV.';
            bridgeResume.hidden = false;
        }
    } finally {
        pairing = false;
        submit.disabled = false;
        resumeButton.disabled = false;
        bridgeResume.disabled = false;
    }
}

resumeButton.addEventListener('click', () => reconnect());
bridgeResume.addEventListener('click', () => reconnect(false, true));
if (!qrCode) reconnect(true);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !qrCode) reconnect(true);
});

async function send(action) {
    if (!session || waiting.length >= 5) {
        return;
    }
    waiting.push({ action, deadline: performance.now() + 400 });
    if (pending) {
        return;
    }
    const token = session;
    pending = true;
    try {
        while (session === token && waiting.length > 0) {
            const next = waiting.shift();
            if (next.deadline < performance.now()) {
                continue;
            }
            try {
                await command('/api/command', next.action, token);
                if (session === token) {
                    message.textContent = '';
                }
            } catch (error) {
                if (session !== token) {
                    break;
                }
                if (error.status === 409) {
                    message.textContent = 'Η TV δεν δέχτηκε την εντολή. Για έλεγχο σε άλλες εφαρμογές, ενεργοποίησε την προσβασιμότητα του Bunny TV.';
                } else {
                    setConnection('');
                    message.textContent = 'Η σύνδεση διακόπηκε. Άνοιξε το Bunny TV και δοκίμασε ξανά.';
                    if (knownDevice) void reconnect(true);
                }
            }
        }
    } finally {
        pending = false;
    }
}

const viewTabs = [...controls.querySelectorAll('[role="tab"]')];
const pad = controls.querySelector('.pad');
let activeTab = 0;
let gesture;
let ignoreTapUntil = 0;

function showTab(index, focus = false) {
    activeTab = index;
    viewTabs.forEach((tab, position) => {
        tab.setAttribute('aria-selected', String(position === activeTab));
        tab.tabIndex = position === activeTab ? 0 : -1;
        document.getElementById(tab.getAttribute('aria-controls')).hidden = position !== activeTab;
    });
    if (focus) viewTabs[activeTab].focus();
}

viewTabs.forEach((tab, index) => {
    tab.addEventListener('click', () => showTab(index));
    tab.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? viewTabs.length - 1 : 1 - activeTab;
        showTab(next, true);
    });
});

controls.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.pointerType === 'mouse') return;
    gesture = { x: event.clientX, y: event.clientY, pad: pad.contains(event.target), id: event.pointerId };
});

controls.addEventListener('pointercancel', () => { gesture = undefined; });
controls.addEventListener('pointerup', event => {
    if (gesture?.id !== event.pointerId) return;
    const { x, y, pad: inPad } = gesture;
    gesture = undefined;
    const dx = event.clientX - x;
    const dy = event.clientY - y;
    const horizontal = Math.abs(dx) >= Math.abs(dy);
    const distance = Math.max(Math.abs(dx), Math.abs(dy));
    if (inPad && distance >= 25) {
        ignoreTapUntil = performance.now() + 400;
        send(horizontal ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
    } else if (!inPad && horizontal && Math.abs(dx) >= 55) {
        ignoreTapUntil = performance.now() + 400;
        showTab(dx < 0 ? 1 : 0);
    }
});

controls.addEventListener('click', event => {
    const button = event.target.closest('button[data-action]');
    if (button && (event.detail === 0 || performance.now() >= ignoreTapUntil)) {
        send(button.dataset.action);
    }
});

document.querySelector('#disconnect').addEventListener('click', async () => {
    const token = session;
    setConnection('');
    message.textContent = '';
    try {
        await command('/api/disconnect', 'disconnect', token);
    } catch {
        message.textContent = 'Κλείσε τη σύνδεση και από την οθόνη του Bunny TV.';
    }
});

document.querySelector('#forget-tv').addEventListener('click', async () => {
    const token = session;
    setConnection('');
    resumeButton.hidden = true;
    bridgeResume.hidden = true;
    knownDevice = undefined;
    await storedDevice.remove().catch(() => {});
    if (token) {
        await command('/api/disconnect', 'forget', token).catch(() => {
            message.textContent = 'Ξέχνα το κινητό και από το μενού Χειριστήριο της TV.';
        });
    }
});

const keys = {
    ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
    Enter: 'ok', Escape: 'back'
};

window.addEventListener('keydown', event => {
    if (!session || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || !Object.hasOwn(keys, event.key)) {
        return;
    }
    if (event.key === 'Enter' && event.target instanceof HTMLButtonElement) {
        return;
    }
    event.preventDefault();
    send(keys[event.key]);
});

const cinematic = document.querySelector('#brand-intro');
const introButton = document.querySelector('#intro-replay');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
let introTimer;
let introAudio;

function showIntro() {
    if (reduceMotion.matches) {
        return;
    }
    clearTimeout(introTimer);
    cinematic.hidden = true;
    void cinematic.offsetWidth;
    cinematic.hidden = false;
    introTimer = setTimeout(() => { cinematic.hidden = true; }, 2550);
}

async function playIntroSound() {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) {
        return;
    }
    if (introAudio && introAudio.state !== 'closed') {
        await introAudio.close();
    }
    const context = new Context();
    introAudio = context;
    await context.resume();
    const start = context.currentTime + .02;
    [293.665, 440, 587.33, 659.255].forEach((frequency, index) => {
        const time = start + index * .18;
        const oscillator = context.createOscillator();
        const volume = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.value = frequency;
        volume.gain.setValueAtTime(.0001, time);
        volume.gain.linearRampToValueAtTime(.12, time + .028);
        volume.gain.exponentialRampToValueAtTime(.0001, time + .63);
        oscillator.connect(volume).connect(context.destination);
        oscillator.start(time);
        oscillator.stop(time + .65);
    });
    setTimeout(() => {
        if (context.state !== 'closed') {
            context.close().catch(() => {});
        }
    }, 1400);
}

showIntro();
introButton.addEventListener('click', () => {
    showIntro();
    playIntroSound().catch(() => {});
});
