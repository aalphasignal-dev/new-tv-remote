const pair = document.querySelector('#pair');
const controls = document.querySelector('#controls');
const status = document.querySelector('#status');
const message = document.querySelector('#message');
const code = document.querySelector('#code');
let session = '';
let pending = false;
const waiting = [];

const encoder = new TextEncoder();

if (window.top !== window.self) {
    pair.hidden = true;
    message.textContent = 'Άνοιξε το Bunny TV σε ξεχωριστή καρτέλα.';
    throw new Error('Embedded pairing is disabled');
}

function hex(bytes) {
    return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}

function unhex(value) {
    return Uint8Array.from(value.match(/../g), pair => parseInt(pair, 16));
}

function decodeCode(text) {
    const value = text.replace(/\s/g, '');
    if (!/^[A-Za-z0-9_-]{22}$/.test(value)) {
        throw new Error('Invalid code');
    }
    const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '=='),
        character => character.charCodeAt(0));
    const [a, b] = bytes;
    if (!(a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168)) {
        throw new Error('Invalid address');
    }
    return { address: 'http://' + bytes.slice(0, 4).join('.') + ':7688', secret: bytes.slice(4) };
}

async function sign(key, text) {
    return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(text)));
}

async function request(path, headers, address) {
    const response = await fetch(address + path, {
        method: 'POST',
        headers,
        mode: 'cors',
        cache: 'no-store',
        redirect: 'error',
        targetAddressSpace: 'local',
        signal: AbortSignal.timeout(path === '/api/pair' ? 4500 : 1200)
    });
    if (!response.ok) {
        const error = new Error('Remote request failed');
        error.status = response.status;
        throw error;
    }
    return response.status === 204 ? null : response.json();
}

async function connect(rawCode) {
    const { address, secret } = decodeCode(rawCode);
    const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' },
        false, ['sign', 'verify']);
    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    const result = await request('/api/pair', {
        'X-NewTV-Nonce': nonce,
        'X-NewTV-Proof': await sign(key, 'pair:' + nonce)
    }, address);
    if (!/^[a-f0-9]{32}$/.test(result?.session) || !/^[a-f0-9]{64}$/.test(result?.proof)
            || !await crypto.subtle.verify('HMAC', key, unhex(result.proof),
                encoder.encode('confirm:' + nonce + ':' + result.session))) {
        throw new Error('TV proof invalid');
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
}

pair.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = pair.querySelector('button');
    submit.disabled = true;
    message.textContent = '';
    try {
        const paired = await connect(code.value);
        code.value = '';
        setConnection(paired);
    } catch (error) {
        message.textContent = error.status === 429 ? 'Περίμενε λίγο πριν δοκιμάσεις ξανά.'
            : 'Έλεγξε τον κωδικό της TV, το κοινό Wi-Fi και την άδεια τοπικού δικτύου στον Chrome.';
    } finally {
        submit.disabled = false;
    }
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
                    message.textContent = 'Η TV δεν δέχτηκε αυτή την εντολή.';
                } else {
                    setConnection('');
                    message.textContent = 'Η σύνδεση διακόπηκε. Άνοιξε νέο κωδικό στο Bunny TV.';
                }
            }
        }
    } finally {
        pending = false;
    }
}

controls.addEventListener('click', event => {
    const button = event.target.closest('button[data-action]');
    if (button) {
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

const keys = {
    ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
    Enter: 'ok', Escape: 'back'
};

window.addEventListener('keydown', event => {
    if (!session || event.altKey || event.ctrlKey || event.metaKey || !Object.hasOwn(keys, event.key)) {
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
    introTimer = setTimeout(() => { cinematic.hidden = true; }, 1680);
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
