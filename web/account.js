const sdkBase = 'https://www.gstatic.com/firebasejs/13.4.0/';
const errors = {
  'auth/invalid-credential': 'The email or password is incorrect.',
  'auth/invalid-login-credentials': 'The email or password is incorrect.',
  'auth/user-not-found': 'The email or password is incorrect.',
  'auth/wrong-password': 'The email or password is incorrect.',
  'auth/email-already-in-use': 'Try signing in or requesting a password reset for this email.',
  'auth/weak-password': 'Use a stronger password and try again.',
  'auth/password-does-not-meet-requirements': 'Choose a longer password with a mix of letters, numbers, and symbols.',
  'auth/too-many-requests': 'Too many attempts. Wait a moment and try again.',
  'auth/network-request-failed': 'Could not connect to Firebase. Try again.',
  'auth/popup-blocked': 'Allow pop-ups for this site to continue with Google, or sign in with email.',
  'auth/popup-closed-by-user': 'Google sign-in was closed. You can try again.',
  'auth/operation-not-allowed': 'This sign-in method needs to be enabled in Firebase Authentication.',
  'auth/unauthorized-domain': 'This website needs to be added to the authorized domains in Firebase Authentication.',
  'auth/auth-domain-config-required': 'Set the Firebase Authentication domain for Google sign-in.',
  'auth/account-exists-with-different-credential': 'This email already has an account. Use its original sign-in method.',
};

export function setupAccount(el, configuration, openDialog) {
  const dialog = el('account-dialog');
  const email = el('account-email');
  const password = el('account-password');
  const modeButtons = [...dialog.querySelectorAll('[data-auth-mode]')];
  const actions = [...dialog.querySelectorAll('button:not([data-close])')];
  let mode = 'signin';
  let sdk;
  let auth;
  let initialization;
  let busy = false;

  function message(text = '') {
    el('account-message').textContent = text;
    el('account-message').hidden = !text;
  }

  function renderUser(user) {
    const name = user ? 'Account' : 'Sign in';
    el('account-open').setAttribute('aria-label', name);
    el('account-label').textContent = name;
    el('account-guest').hidden = Boolean(user);
    el('account-profile').hidden = !user;
    el('profile-email').textContent = user?.email ?? '';
    el('profile-state').textContent = user?.emailVerified ? 'Email verified' : 'Email verification pending';
    el('profile-verify').hidden = !user || user.emailVerified;
  }

  function selectMode(next) {
    mode = next;
    const signingUp = next === 'signup';
    password.autocomplete = signingUp ? 'new-password' : 'current-password';
    password.minLength = signingUp ? 6 : 1;
    el('account-submit').textContent = signingUp ? 'Create account' : 'Sign in';
    el('account-reset').hidden = signingUp;
    for (const button of modeButtons) button.setAttribute('aria-pressed', String(button.dataset.authMode === next));
    message();
  }

  async function initialize() {
    const config = (await configuration).firebase;
    const local = ['localhost', '127.0.0.1'].includes(location.hostname);
    if (!config || (config.emulator && !local)) {
      message('Sign-in is unavailable until Firebase Authentication is configured for this storefront.');
      return;
    }
    const { emulator, ...options } = config;
    try {
      const modules = await Promise.all([
        import(sdkBase + 'firebase-app.js'),
        import(sdkBase + 'firebase-auth.js'),
      ]);
      sdk = modules[1];
      const app = modules[0].initializeApp(emulator ? { ...options, authDomain: location.host } : options);
      auth = sdk.getAuth(app);
      if (emulator) {
        sdk.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
        el('account-mode').textContent = 'Local Firebase test mode. Email action links appear in the emulator log.';
        el('account-mode').hidden = false;
      }
      await auth.authStateReady();
      sdk.onAuthStateChanged(auth, renderUser);
      message();
      renderUser(auth.currentUser);
    } catch {
      auth = undefined;
      message('Could not start Firebase Authentication. Reload the storefront to try again.');
    }
  }

  async function run(action) {
    if (!auth || busy) return;
    busy = true;
    for (const control of actions) control.disabled = true;
    message('Working…');
    try {
      message(await action());
    } catch (error) {
      message(errors[error.code] ?? 'Firebase could not complete this request. Try again.');
    } finally {
      busy = false;
      for (const control of actions) control.disabled = false;
    }
  }

  el('account-open').onclick = () => {
    openDialog('account-dialog');
    initialization ??= initialize();
  };
  dialog.addEventListener('close', () => { password.value = ''; });
  for (const button of modeButtons) button.onclick = () => selectMode(button.dataset.authMode);
  el('account-google').onclick = () => void run(async () => {
    const provider = new sdk.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    await sdk.signInWithPopup(auth, provider);
    password.value = '';
    return 'Signed in with Google.';
  });
  el('account-form').onsubmit = (event) => {
    event.preventDefault();
    const address = email.value.trim();
    const secret = password.value;
    void run(async () => {
      if (mode === 'signin') {
        await sdk.signInWithEmailAndPassword(auth, address, secret);
        password.value = '';
        return 'Signed in.';
      }
      const { user } = await sdk.createUserWithEmailAndPassword(auth, address, secret);
      password.value = '';
      try {
        await sdk.sendEmailVerification(user);
        return 'Account created. Check your email for the verification link.';
      } catch {
        return 'Account created. Use Send verification email to request a link.';
      }
    });
  };
  el('account-reset').onclick = () => {
    if (!email.reportValidity()) return;
    void run(async () => {
      try {
        await sdk.sendPasswordResetEmail(auth, email.value.trim());
      } catch (error) {
        if (error.code !== 'auth/user-not-found') throw error;
      }
      return 'If there is an account for this email, a password reset link is on its way.';
    });
  };
  el('send-verification').onclick = () => void run(async () => {
    await sdk.sendEmailVerification(auth.currentUser);
    return 'Check your email for the verification link.';
  });
  el('refresh-verification').onclick = () => void run(async () => {
    const user = auth.currentUser;
    await sdk.reload(user);
    renderUser(user);
    return user.emailVerified ? 'Email address verified.' : 'Open the verification link in your email, then check again.';
  });
  el('account-signout').onclick = () => void run(async () => {
    await sdk.signOut(auth);
    selectMode('signin');
    email.value = '';
    return 'Signed out.';
  });
}
