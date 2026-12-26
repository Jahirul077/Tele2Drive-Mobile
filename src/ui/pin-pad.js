// Sleek full-screen PIN Lock overlay (unlock / setup / verify) with keyboard support.
import { icons } from './icons.js';

export class PinPad {
  constructor() {
    this.el = null;
    this.value = '';
    this.step = 'enter'; // enter | confirm
    this.firstPin = '';
    this.keyHandler = null;
  }

  isOpen() {
    return !!this.el;
  }

  /**
   * Opens the PIN pad.
   * mode: 'unlock' (no cancel, verifies with onVerify(pin))
   *     | 'verify' (cancellable, verifies with onVerify(pin))
   *     | 'setup'  (cancellable, enter + confirm, calls onComplete(pin))
   */
  open({ mode = 'unlock', title = 'Enter PIN', subtitle = '', onVerify, onComplete, onCancel }) {
    this.close();
    this.value = '';
    this.step = 'enter';
    this.firstPin = '';

    const el = document.createElement('div');
    el.className = 'lock-screen';
    el.innerHTML = `
      <img class="lock-logo" src="./icon.png" alt="MeghSilo" />
      <h2 class="lock-title">${title}</h2>
      <p class="lock-sub">${subtitle}</p>
      <div class="pin-dots">
        <span class="pin-dot"></span>
        <span class="pin-dot"></span>
        <span class="pin-dot"></span>
        <span class="pin-dot"></span>
      </div>
      <div class="lock-err"></div>
      <div class="keypad">
        ${['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => `<button class="key-btn" data-key="${d}">${d}</button>`).join('')}
        <button class="key-btn ghost" data-key="cancel">${mode === 'unlock' ? '' : 'Cancel'}</button>
        <button class="key-btn" data-key="0">0</button>
        <button class="key-btn ghost" data-key="back" aria-label="Delete">${icons.backspace}</button>
      </div>
    `;
    document.body.appendChild(el);
    this.el = el;

    const dotsEl = el.querySelector('.pin-dots');
    const dotEls = [...el.querySelectorAll('.pin-dot')];
    const titleEl = el.querySelector('.lock-title');
    const subEl = el.querySelector('.lock-sub');
    const errEl = el.querySelector('.lock-err');

    const updateDots = () => {
      dotEls.forEach((d, i) => d.classList.toggle('filled', i < this.value.length));
    };

    const shake = (msg) => {
      errEl.textContent = msg || 'Incorrect PIN';
      dotsEl.classList.remove('shake');
      void dotsEl.offsetWidth;
      dotsEl.classList.add('shake');
      this.value = '';
      setTimeout(() => updateDots(), 180);
    };

    const handleSubmit = async () => {
      const pin = this.value;
      if (mode === 'setup') {
        if (this.step === 'enter') {
          this.firstPin = pin;
          this.step = 'confirm';
          this.value = '';
          titleEl.textContent = 'Confirm PIN';
          subEl.textContent = 'Re-enter your 4-digit PIN';
          errEl.textContent = '';
          updateDots();
          return;
        }
        if (pin !== this.firstPin) {
          this.step = 'enter';
          this.firstPin = '';
          titleEl.textContent = title;
          subEl.textContent = subtitle;
          shake('PINs did not match. Try again.');
          return;
        }
        this.close();
        if (onComplete) await onComplete(pin);
        return;
      }

      // unlock / verify
      const ok = onVerify ? await onVerify(pin) : false;
      if (ok) {
        this.close();
      } else {
        shake('Wrong PIN. Try again.');
      }
    };

    const handleInput = (key) => {
      if (key === 'cancel') {
        if (mode === 'unlock') return;
        this.close();
        if (onCancel) onCancel();
        return;
      }
      if (key === 'back') {
        this.value = this.value.slice(0, -1);
        errEl.textContent = '';
        updateDots();
        return;
      }
      if (/^\d$/.test(key) && this.value.length < 4) {
        this.value += key;
        errEl.textContent = '';
        updateDots();
        if (this.value.length === 4) {
          setTimeout(() => { handleSubmit(); }, 110);
        }
      }
    };

    el.querySelectorAll('[data-key]').forEach((btn) => {
      btn.addEventListener('click', () => handleInput(btn.dataset.key));
    });

    this.keyHandler = (e) => {
      if (/^\d$/.test(e.key)) handleInput(e.key);
      else if (e.key === 'Backspace') handleInput('back');
      else if (e.key === 'Escape' && mode !== 'unlock') handleInput('cancel');
    };
    window.addEventListener('keydown', this.keyHandler);
  }

  close() {
    if (this.keyHandler) {
      window.removeEventListener('keydown', this.keyHandler);
      this.keyHandler = null;
    }
    if (this.el) {
      this.el.remove();
      this.el = null;
    }
    this.value = '';
  }
}
