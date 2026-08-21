/* auth.js — sign-in / registration screen.

   Refresh behaviour: if a valid session cookie already exists we never show
   this screen at all, we go straight to the ballot. Half-typed registration
   details survive a refresh too (everything except the password). */
(function () {
  'use strict';
  const { $, $$, api, toast, applyTheme, currentTheme, initTheme, store, debounce } = App;

  const DRAFT_KEY = 'ballot.registerDraft';
  const TAB_KEY = 'ballot.authTab';

  const loginForm = $('#panel-login');
  const registerForm = $('#panel-register');
  const tabs = $('.tabs');

  initTheme();

  /* ---------------- Tabs ---------------- */
  function showTab(name) {
    const isRegister = name === 'register';
    tabs.classList.toggle('on-register', isRegister);
    $('#tab-login').classList.toggle('active', !isRegister);
    $('#tab-register').classList.toggle('active', isRegister);
    $('#tab-login').setAttribute('aria-selected', String(!isRegister));
    $('#tab-register').setAttribute('aria-selected', String(isRegister));
    loginForm.classList.toggle('hidden', isRegister);
    registerForm.classList.toggle('hidden', !isRegister);
    store.set(TAB_KEY, name);
    setTimeout(() => $((isRegister ? registerForm : loginForm).querySelector('input') ? 'input' : 'button', isRegister ? registerForm : loginForm)?.focus(), 60);
  }

  $('#tab-login').addEventListener('click', () => showTab('login'));
  $('#tab-register').addEventListener('click', () => showTab('register'));
  $$('[data-goto]').forEach((btn) => btn.addEventListener('click', () => showTab(btn.dataset.goto)));

  /* ---------------- Theme ---------------- */
  $('#theme-toggle').addEventListener('click', () => {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });

  /* ---------------- Password reveal + strength ---------------- */
  $$('[data-reveal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.reveal);
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      btn.style.opacity = show ? '1' : '';
      input.focus();
    });
  });

  $('#reg-password').addEventListener('input', (event) => {
    const value = event.target.value;
    let score = 0;
    if (value.length >= 8) score++;
    if (/[A-Za-z]/.test(value) && /[0-9]/.test(value)) score++;
    if (value.length >= 12) score++;
    if (/[^A-Za-z0-9]/.test(value)) score++;
    const meter = $('#pw-meter');
    meter.style.width = `${Math.min(100, score * 25)}%`;
    meter.className = score >= 4 ? 'good' : score >= 2 ? 'mid' : '';
  });

  /* ---------------- Errors ---------------- */
  function clearErrors(form) {
    $$('.field-error', form).forEach((node) => (node.textContent = ''));
    $$('.input', form).forEach((node) => node.classList.remove('error'));
  }

  function showError(form, message, field) {
    const target = $(`[data-error-for="${field || 'form'}"]`, form) || $('[data-error-for="form"]', form);
    if (target) target.textContent = message;
    if (field) {
      const input = $(`[name="${field === 'student_no' ? 'studentNo' : field === 'full_name' ? 'fullName' : field}"]`, form);
      if (input) {
        input.classList.add('error');
        input.focus();
      }
    }
  }

  function busy(button, on) {
    button.disabled = on;
    button.classList.toggle('busy', on);
    if (on && !button.querySelector('.spinner')) button.prepend(App.el('span', { class: 'spinner' }));
  }

  /* ---------------- Submit ---------------- */
  loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(loginForm);
    const button = $('#login-submit');
    const body = {
      studentNo: $('#login-id').value.trim(),
      password: $('#login-password').value,
    };
    if (!body.studentNo) return showError(loginForm, 'Enter your student ID number.', 'student_no');
    if (!body.password) return showError(loginForm, 'Enter your password.', 'password');

    busy(button, true);
    try {
      await api.post('/api/login', body);
      store.remove(DRAFT_KEY);
      location.href = '/ballot';
    } catch (err) {
      showError(loginForm, err.message, err.field);
    } finally {
      busy(button, false);
    }
  });

  registerForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearErrors(registerForm);
    const button = $('#register-submit');
    const body = {
      fullName: $('#reg-name').value.trim(),
      studentNo: $('#reg-id').value.trim(),
      email: $('#reg-email').value.trim(),
      password: $('#reg-password').value,
    };
    const confirm = $('#reg-confirm').value;

    if (!body.fullName) return showError(registerForm, 'Enter your full name.', 'full_name');
    if (!body.studentNo) return showError(registerForm, 'Enter your student ID number.', 'student_no');
    if (!body.email) return showError(registerForm, 'Enter your school email.', 'email');
    if (body.password !== confirm) return showError(registerForm, 'The two passwords do not match.', 'confirm');

    busy(button, true);
    try {
      await api.post('/api/register', body);
      store.remove(DRAFT_KEY);
      toast.ok('Account created. Taking you to the ballot…');
      setTimeout(() => (location.href = '/ballot'), 450);
    } catch (err) {
      showError(registerForm, err.message, err.field);
    } finally {
      busy(button, false);
    }
  });

  /* ---------------- Refresh fallback for the register form ---------------- */
  const saveDraft = debounce(() => {
    store.set(DRAFT_KEY, {
      fullName: $('#reg-name').value,
      studentNo: $('#reg-id').value,
      email: $('#reg-email').value,
    });
  }, 350);

  ['#reg-name', '#reg-id', '#reg-email'].forEach((sel) => $(sel).addEventListener('input', saveDraft));

  function restoreDraft() {
    const draft = store.get(DRAFT_KEY);
    if (!draft) return;
    $('#reg-name').value = draft.fullName || '';
    $('#reg-id').value = draft.studentNo || '';
    $('#reg-email').value = draft.email || '';
    if (draft.fullName || draft.studentNo || draft.email) showTab('register');
  }

  /* ---------------- Boot ---------------- */
  (async function boot() {
    // Already signed in? Skip this screen entirely — that is the refresh fallback.
    try {
      const session = await api.get('/api/session');
      if (session.authenticated) {
        location.replace('/ballot');
        return;
      }
    } catch {
      /* offline server — let the user try anyway */
    }

    try {
      const config = await api.get('/api/public-config');
      document.title = `${config.title} — Sign in`;
      $('#brand-title').textContent = config.title;
      $('#brand-subtitle').textContent = config.subtitle || 'Student Council Elections';
      if (config.subtitle === '') $('#brand-subtitle').style.display = 'none';
      if (config.logo) $('#brand-logo').src = config.logo;

      if (!config.allowSelfRegister) {
        $('#tab-register').disabled = true;
        $('#tab-register').title = 'Registration is closed — ask the administrator to add your account.';
        $$('[data-goto="register"]').forEach((node) => node.closest('.switch-line')?.remove());
        showTab('login');
      }

      if (config.emailRules.length) {
        const rule = config.emailRules[0];
        $('#email-format-hint').textContent = `Accepted format: ${rule.label}`;
      }

      const state = config.state;
      const badge = $('#brand-state-badge');
      const foot = $('#foot-state');
      $('#brand-state').hidden = false;
      if (state.votingAllowed) {
        badge.textContent = 'Voting is open';
        badge.classList.add('live');
        foot.textContent = 'voting is open';
      } else if (state.paused) {
        badge.textContent = 'Voting paused';
        foot.textContent = 'voting is paused';
      } else if (state.closed) {
        badge.textContent = 'Ballot closed';
        foot.textContent = 'the ballot is closed';
      } else {
        badge.textContent = 'Ballot not open yet';
        foot.textContent = 'the ballot has not opened yet';
      }
    } catch {
      $('#foot-state').textContent = 'cannot reach the server';
    }

    restoreDraft();
    const savedTab = store.get(TAB_KEY);
    if (savedTab === 'register' && !$('#tab-register').disabled) showTab('register');
  })();
})();
