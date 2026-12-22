import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  Easing,
  Image as RNImage,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TurboModuleRegistry,
  useWindowDimensions,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Ai from './src/ai';
import { AvatarDot, ChatIcon, COLORS, MessageActions, Orb, WaveBubble } from './src/components';

const CONV_KEY = 'lix_conversations_v1';
const SETTINGS_KEY = 'lix_settings_v1';
const WELCOME_KEY = 'lix_welcome_seen_v1';
const MONO = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });
const MODES = [
  { id: 'chat', label: 'chat', icon: 'chat', color: '#ffffff' },
  { id: 'image', label: 'image', icon: 'image', color: '#ffffff' },
  { id: 'summarise', label: 'summarise', icon: 'document-text', color: '#ffffff' },
  { id: 'ideas', label: 'ideas', icon: 'bulb', color: '#ffffff' },
];
const SURPRISES = [
  'Surprise me with a short, magical story about a Harare bookshop that comes alive at night.',
  'Surprise me with a creative idea for a small coffee brand in Zimbabwe.',
  'Tell me a surprising true fact and turn it into a 4-line poem.',
  'Invent a fun weekend adventure itinerary for Harare on a small budget.',
  'Give me a plot twist for a story about twin siblings who swap places for a day.',
];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const firstNameOf = (u) => {
  if (!u) return 'Hendricks';
  const n = String(u.name || '').trim();
  if (n) return n.split(/\s+/)[0];
  return String(u.email || 'Hendricks').split('@')[0];
};
function timeLabel(ts) {
  if (!ts) return '';
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return mins + 'm';
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// Speech-to-text: NEVER touch the package unless the native module is really
// present. Expo Go (iOS) doesn't ship ExpoSpeechRecognition. Presence is
// checked via the JSI global / TurboModuleRegistry only — deliberately NOT
// via require('expo')/requireOptionalNativeModule or NativeModules: loading
// the package (or the modules-core proxy it pulls in) crashes Expo Go with
// "Cannot read property 'forEach' of null" while iterating its module proxy.
let cachedSR;
function loadSR() {
  if (cachedSR !== undefined) return cachedSR;
  cachedSR = null;
  try {
    let present = false;
    try {
      const jsiModule = globalThis.expo && globalThis.expo.modules && globalThis.expo.modules.ExpoSpeechRecognition;
      if (jsiModule) present = true;
    } catch (e) {}
    if (!present) {
      try {
        present = !!TurboModuleRegistry.get('ExpoSpeechRecognition');
      } catch (e) {}
    }
    if (!present) return null;
    cachedSR = require('expo-speech-recognition').ExpoSpeechRecognitionModule || null;
  } catch (e) {
    cachedSR = null;
  }
  return cachedSR;
}

function IconBtn({ icon, onPress, size = 20, color = '#f2f2f2', style }) {
  return (
    <Pressable onPress={onPress} hitSlop={10} accessibilityRole="button" style={[{ width: 42, height: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 999 }, style]}>
      <Ionicons name={icon} size={size} color={color} />
    </Pressable>
  );
}

// Chat mode uses the custom pill-bubble ChatIcon; other modes use Ionicons.
function ModeIcon({ md, size, animate = false }) {
  if (md.id === 'chat') return <ChatIcon size={size + 8} animate={animate} />;
  return <Ionicons name={md.icon} size={size} color="#ffffff" />;
}

// Frosted blurred background picture (welcome + home): blurred image,
// dark gradient for legibility, and a light frost veil on top.
function FrostedBg() {
  return (
    <>
      <Image
        source={require('./assets/welcome-bg.jpg')}
        style={StyleSheet.absoluteFill}
        blurRadius={11}
        contentFit="cover"
      />
      <LinearGradient
        colors={['rgba(0,0,0,0.10)', 'rgba(0,0,0,0.30)', 'rgba(0,0,0,0.60)']}
        style={StyleSheet.absoluteFill}
        pointerEvents="none"
      />
      <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(255,255,255,0.05)' }]} pointerEvents="none" />
    </>
  );
}

// Smooth slide/fade-in transition wrapper (plays on mount / when key changes).
function SlideIn({ children, style, fill = true }) {
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    v.setValue(0);
    Animated.timing(v, {
      toValue: 1,
      duration: 420,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [v]);
  // Memoized: creating interpolations during render on every re-render
  // corrupts RN's Animated node graph ("forEach of null" in flushValue).
  const translateX = useMemo(
    () => v.interpolate({ inputRange: [0, 1], outputRange: [38, 0] }),
    [v]
  );
  return (
    <Animated.View
      style={[
        fill ? { flex: 1 } : null,
        {
          opacity: v,
          transform: [{ translateX }],
        },
        style,
      ]}
    >
      {children}
    </Animated.View>
  );
}

// Image-generation skeleton: tool-panel shape with a pulsing placeholder
// where the picture will land, shown while generation is in flight.
function SkeletonImage({ imageHeight = 250 }) {
  const v = useRef(new Animated.Value(0.35)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(v, { toValue: 0.9, duration: 720, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
        Animated.timing(v, { toValue: 0.35, duration: 720, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [v]);
  return (
    <View style={styles.toolPanel}>
      <View style={styles.toolHead}>
        <Ionicons name="construct" size={18} color="#ffffff" />
        <Text style={styles.toolName}>generate_image <Text style={styles.toolArg}>· creating…</Text></Text>
      </View>
      <Animated.View style={{ height: imageHeight, backgroundColor: '#2e2e2e', opacity: v }} />
      <View style={{ padding: 18, gap: 11 }}>
        <Animated.View style={[styles.skelLine, { width: '74%', opacity: v }]} />
        <Animated.View style={[styles.skelLine, { width: '46%', opacity: v }]} />
        <Animated.View style={[styles.skelLine, { width: '60%', opacity: v }]} />
      </View>
    </View>
  );
}

function UserAvatar({ name, size = 32 }) {
  const letter = String(firstNameOf(name ? { name } : null) || 'Y').charAt(0).toUpperCase();
  return (
    <View style={{ width: size, height: size, borderRadius: 999, backgroundColor: '#2e2e2e', alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ color: '#ffffff', fontWeight: '700', fontSize: size * 0.4 }}>{letter}</Text>
    </View>
  );
}

// Captures render errors and shows the full stack in-app (Settings → Diagnostics
// keeps the last captured error) so device-only crashes can be diagnosed.
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, stack: '' };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    const text =
      String((error && error.stack) || error) +
      '\n\n' +
      String((info && info.componentStack) || '');
    this.setState({ stack: text });
    try { AsyncStorage.setItem('lix_last_error', text).catch(() => {}); } catch (e) {}
  }

  render() {
    if (this.state.error) {
      return (
        <SafeAreaView style={styles.screen} edges={['top', 'left', 'right', 'bottom']}>
          <ScrollView contentContainerStyle={{ padding: 22 }}>
            <Text style={{ color: '#f87171', fontSize: 17, fontWeight: '800' }}>Something broke</Text>
            <Text style={{ color: '#ffffff', fontSize: 15, fontWeight: '600', marginTop: 10 }}>
              {String((this.state.error && this.state.error.message) || this.state.error)}
            </Text>
            <Text style={{ fontFamily: MONO, color: '#b8b8b8', fontSize: 11, lineHeight: 17, marginTop: 14 }}>
              {this.state.stack}
            </Text>
            <Pressable
              onPress={() => this.setState({ error: null, stack: '' })}
              style={[styles.primaryBtn, { marginTop: 22 }]}
            >
              <Text style={styles.primaryBtnTxt}>Try again</Text>
            </Pressable>
          </ScrollView>
        </SafeAreaView>
      );
    }
    return this.props.children;
  }
}

function AppShell() {
  const insets = useSafeAreaInsets();
  const { width: winW, height: winH } = useWindowDimensions();
  const [view, setView] = useState('home'); // welcome | home | chat | voice | auth | settings
  const [authTab, setAuthTab] = useState('login');
  const [welcomeSeen, setWelcomeSeen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [proOpen, setProOpen] = useState(false);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [drawerQuery, setDrawerQuery] = useState('');
  const [lightbox, setLightbox] = useState(null);

  const [user, setUser] = useState(null);
  const [usage, setUsage] = useState(null);
  const [authNotice, setAuthNotice] = useState('');
  const [debugError, setDebugError] = useState('');

  const [conversations, setConversations] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [loaded, setLoaded] = useState(false);

  const [input, setInput] = useState('');
  const [mode, setMode] = useState('chat');
  const [attachment, setAttachment] = useState(null);
  // Per-session generation tracking: starting a new session never cancels
  // another session's in-flight work — it keeps running in the background
  // and its reply lands in its own session.
  const [busyMap, setBusyMap] = useState({}); // { [convId]: label }
  const abortRefs = useRef({}); // { [convId]: AbortController }
  const chatScrollRef = useRef(null);
  const inputRef = useRef(null);

  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [srAvailable, setSrAvailable] = useState(null);
  const [voiceHint, setVoiceHint] = useState('');

  const [baseUrl, setBaseUrl] = useState(Ai.getBaseUrl());
  const [serverStatus, setServerStatus] = useState('idle'); // idle | searching | online | offline
  const [customKey, setCustomKey] = useState('');
  const [settingsMsg, setSettingsMsg] = useState('');

  const activeConv = conversations.find((c) => c.id === activeId) || null;
  const messages = activeConv ? activeConv.messages : [];
  const activeBusyLabel = activeId ? busyMap[activeId] : null;
  const busy = !!activeBusyLabel;
  const busyLabel = activeBusyLabel || 'Working…';
  const modeMeta = MODES.find((m) => m.id === mode) || MODES[0];

  useEffect(() => {
    (async () => {
      try {
        const s = await AsyncStorage.getItem(SETTINGS_KEY);
        if (s) {
          const parsed = JSON.parse(s);
          if (parsed.baseUrl) { Ai.setBaseUrl(parsed.baseUrl); setBaseUrl(parsed.baseUrl); }
          if (parsed.customKey) { Ai.setCustomKey(parsed.customKey); setCustomKey(parsed.customKey); }
        }
      } catch (e) {}
      await Ai.loadToken();
      // Find the server on this network by itself, then silently sign in with a
      // per-device account. First-run users wait (max 4s) so they are signed in
      // before the welcome decision; returning users are never blocked.
      if (!Ai.getToken()) {
        await Promise.race([reconnect().catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
      } else {
        reconnect().catch(() => {});
      }
      // First-run welcome page for new users (returning signed-in users skip it).
      try {
        const seen = await AsyncStorage.getItem(WELCOME_KEY);
        if (!seen) {
          if (Ai.getToken()) {
            await AsyncStorage.setItem(WELCOME_KEY, '1').catch(() => {});
          } else {
            setWelcomeSeen(false);
            setView('welcome');
          }
        }
      } catch (e) {}
      try {
        const raw = await AsyncStorage.getItem(CONV_KEY);
        if (raw) {
          const list = JSON.parse(raw);
          if (Array.isArray(list) && list.length) {
            setConversations(list);
            setActiveId(list[0].id);
          }
        }
      } catch (e) {}
      try {
        const le = await AsyncStorage.getItem('lix_last_error');
        if (le) setDebugError(le);
      } catch (e) {}
      setLoaded(true);
      await refreshMe();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!loaded) return undefined;
    const t = setTimeout(() => {
      AsyncStorage.setItem(CONV_KEY, JSON.stringify(conversations)).catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [conversations, loaded]);

  useEffect(() => {
    const mod = loadSR();
    if (!mod || typeof mod.addListener !== 'function') { setSrAvailable(false); return undefined; }
    const subs = [];
    try {
      subs.push(mod.addListener('start', () => setListening(true)));
      subs.push(mod.addListener('end', () => setListening(false)));
      subs.push(mod.addListener('result', (event) => {
        const t = event && event.results && event.results[0] && event.results[0].transcript;
        if (t) setTranscript(t);
      }));
      subs.push(mod.addListener('error', () => setListening(false)));
    } catch (e) {}
    try {
      const av = typeof mod.isRecognitionAvailable === 'function' ? mod.isRecognitionAvailable() : true;
      if (av && typeof av.then === 'function') av.then((v) => setSrAvailable(!!v)).catch(() => setSrAvailable(false));
      else setSrAvailable(!!av);
    } catch (e) { setSrAvailable(false); }
    return () => { try { (subs || []).forEach((s) => { try { s && s.remove && s.remove(); } catch (e) {} }); } catch (e) {} };
  }, []);

  // Capture global JS errors (with stack) into Settings → Diagnostics,
  // while still forwarding to the previous handler (LogBox/dev overlay).
  useEffect(() => {
    const utils = global.ErrorUtils;
    if (!utils || typeof utils.setGlobalHandler !== 'function') return undefined;
    const prev = typeof utils.getGlobalHandler === 'function' ? utils.getGlobalHandler() : null;
    const handler = (error, isFatal) => {
      try {
        const text = String((error && error.stack) || error);
        AsyncStorage.setItem('lix_last_error', text).catch(() => {});
        setDebugError(text);
      } catch (e) {}
      if (prev) { try { prev(error, isFatal); } catch (e) {} }
    };
    try { utils.setGlobalHandler(handler); } catch (e) {}
    return () => { try { utils.setGlobalHandler(prev); } catch (e) {} };
  }, []);

  const refreshMe = useCallback(async () => {
    if (!Ai.getToken()) { setUser(null); setUsage(null); return; }
    try {
      const d = await Ai.apiMe();
      setUser(d.user || null);
      setUsage(d.usage || null);
    } catch (e) {
      if (e && e.authExpired) { setUser(null); setUsage(null); }
    }
  }, []);

  // Auto-login for now: create (once) and reuse a device account on our server,
  // stored in SecureStore, so the app opens signed-in with no sign-in friction.
  const autoLogin = useCallback(async () => {
    const withTimeout = (p, ms) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
    try {
      let email = await Ai.getSecure('lix_auto_email');
      let pass = await Ai.getSecure('lix_auto_pass');
      if (!email || !pass) {
        const rand = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        email = `lix-${rand}@blubrands.local`;
        pass = 'Lix' + rand + '!9x';
        await Ai.setSecure('lix_auto_email', email);
        await Ai.setSecure('lix_auto_pass', pass);
      }
      try {
        const d = await withTimeout(Ai.apiRegister('LIX User', email, pass), 7000);
        await Ai.saveToken(d.token);
        return d;
      } catch (e1) {
        if (e1 && /already exists/i.test(String(e1.message || ''))) {
          const d = await withTimeout(Ai.apiLogin(email, pass), 7000);
          await Ai.saveToken(d.token);
          return d;
        }
        throw e1;
      }
    } catch (e) {
      return null; // server unreachable — app opens signed-out, manual sign-in still available
    }
  }, []);

  // Find (or re-find) the server, then sign in / refresh if we reached it.
  const reconnect = useCallback(async () => {
    const ok = await Ai.connect();
    if (ok) {
      if (!Ai.getToken()) { try { await autoLogin(); } catch (e) {} }
      refreshMe();
    }
    return ok;
  }, [autoLogin, refreshMe]);

  // Stay connected: re-check when the app returns to the foreground and when the Wi-Fi changes.
  useEffect(() => {
    const off = Ai.onServerChange((s) => {
      setServerStatus(s.status);
      if (s.base) setBaseUrl(s.base);
    });
    setServerStatus(Ai.getServerStatus().status);
    let last = 0;
    const kick = () => {
      const now = Date.now();
      if (now - last < 4000) return;
      last = now;
      reconnect().catch(() => {});
    };
    const sub = AppState.addEventListener('change', (st) => { if (st === 'active') kick(); });
    let netSub = null;
    try {
      const Network = require('expo-network');
      if (Network.addNetworkStateListener) netSub = Network.addNetworkStateListener(() => kick());
    } catch (e) {}
    return () => {
      off();
      try { sub.remove(); } catch (e) {}
      try { if (netSub && netSub.remove) netSub.remove(); } catch (e) {}
    };
  }, [reconnect]);

  // Settings -> Test connection
  const testConnection = async () => {
    setSettingsMsg('Testing connection…');
    let ping = await Ai.pingServer();
    if (!ping.ok) {
      setSettingsMsg('Looking for the LIX server on your Wi-Fi…');
      const ok = await Ai.connect();
      if (!ok) { setSettingsMsg(`✗ Server not found.\n${ping.hint}`); return; }
    }
    try {
      if (!Ai.getToken()) await autoLogin();
      const n = await Ai.apiModelsCount();
      setSettingsMsg(`✓ Connected to ${Ai.getBaseUrl()} — ${n} AI models ready.`);
      refreshMe();
    } catch (e) { setSettingsMsg(`✗ ${e.message}`); }
  };

  // Settings -> Find server automatically (also clears any manual address)
  const findServer = async () => {
    setSettingsMsg('Searching your Wi-Fi for the LIX server…');
    Ai.setBaseUrl('');
    try {
      const raw = await AsyncStorage.getItem(SETTINGS_KEY);
      const cur = raw ? JSON.parse(raw) : {};
      delete cur.baseUrl;
      await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify(cur));
    } catch (e) {}
    const ok = await reconnect();
    setSettingsMsg(ok ? `✓ Found the LIX server at ${Ai.getBaseUrl()}` : '✗ Server not found. Start server.js on your computer and keep both devices on the same Wi-Fi.');
  };

  // Optional manual override (advanced)
  const saveServerUrl = async () => {
    let u = String(baseUrl || '').trim();
    if (!u) { await findServer(); return; }
    if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
    Ai.setBaseUrl(u);
    setBaseUrl(Ai.getBaseUrl());
    try {
      const raw = await AsyncStorage.getItem(SETTINGS_KEY);
      const cur = raw ? JSON.parse(raw) : {};
      cur.baseUrl = Ai.getBaseUrl();
      await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify(cur));
    } catch (e) {}
    await testConnection();
  };

  const patchConv = useCallback((id, fn) => {
    setConversations((prev) => prev.map((c) => (c.id === id ? fn(c) : c)));
  }, []);

  const ensureConv = useCallback(() => {
    if (activeId && conversations.some((c) => c.id === activeId)) return activeId;
    const conv = { id: uid(), title: 'New session', createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    setConversations((prev) => [conv].concat(prev));
    setActiveId(conv.id);
    return conv.id;
  }, [activeId, conversations]);

  const pushMessages = useCallback((convId, newMsgs) => {
    const stamped = newMsgs.map((m) => (m.ts ? m : Object.assign({}, m, { ts: Date.now() })));
    patchConv(convId, (c) => ({
      ...c,
      title: c.messages.length === 0 && stamped[0] && stamped[0].role === 'user'
        ? String(stamped[0].text || 'New session').slice(0, 36)
        : c.title,
      updatedAt: Date.now(),
      messages: c.messages.concat(stamped),
    }));
  }, [patchConv]);

  // Login is skipped: guest mode always proceeds. Generation quietly uses
  // the auto-login device account; manual sign-in stays optional in Settings.
  const requireAuth = useCallback(() => true, []);

  const stopBusy = (convId) => {
    const id = convId || activeId;
    try { if (id && abortRefs.current[id]) abortRefs.current[id].abort(); } catch (e) {}
  };
  const setBusyFor = (id, label) => { if (id) setBusyMap((prev) => ({ ...prev, [id]: label })); };
  const clearBusyFor = (id) => {
    if (!id) return;
    delete abortRefs.current[id];
    setBusyMap((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const runGeneration = useCallback(async (text, opts) => {
    const o = opts || {};
    const convId = o.convIdOverride || ensureConv();
    const effMode = o.modeOverride || mode;
    const att = o.attachmentOverride !== undefined ? o.attachmentOverride : attachment;
    const userMsg = o.userMsg || {
      id: uid(), role: 'user', text, mode: effMode, ts: Date.now(),
      attachmentUri: att ? att.uri : null,
      imagePrompt: effMode === 'image' ? text : null,
    };
    if (!o.skipUserBubble) pushMessages(convId, [userMsg]);
    setAttachment(null);
    setInput('');
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (controller) abortRefs.current[convId] = controller;
    const signal = controller ? controller.signal : undefined;
    setBusyFor(convId, effMode === 'image' ? 'generate_image…' : 'Working…');

    const pushAssistant = (msg) => pushMessages(convId, [Object.assign({ id: uid(), role: 'assistant', ts: Date.now() }, msg)]);
    const fail = (e) => {
      if (e && e.name === 'AbortError') { pushAssistant({ kind: 'note', text: 'Stopped.' }); return; }
      if (e && e.authExpired) {
        pushAssistant({ kind: 'error', text: 'Error: could not sign in automatically — make sure the backend is running (node server.js), then try again.' });
        return;
      }
      pushAssistant({ kind: 'error', text: `Error: ${e && e.message ? e.message : 'Something went wrong — try again shortly.'}` });
      if (e && e.usageLimit) setProOpen(true);
    };

    try {
      if (att && att.uri && /\b(edit|change|replace|remove|retouch|modify|update|swap|erase|fix|enhance|restyle|recolor|recolour|adjust|transform|make|add)\b/i.test(text || '')) {
        setBusyFor(convId, 'editing image…');
        const dataUri = await Ai.fileToDataUri(att.uri);
        const edited = await Ai.editImage(text, dataUri);
        pushAssistant({
          kind: 'image', prompt: text, mode: 'image',
          text: `Here's your edited design — tap the repost icon for another version, or tell me what to tweak next.`,
          images: [{ uri: edited.uri, name: edited.name, model: edited.model }],
        });
        return;
      }

      if (effMode === 'image') {
        setBusyFor(convId, `generate_image · ${Ai.imageModelName(Ai.pickImageModel(text))}…`);
        const img = await Ai.generateImage(text, {});
        pushAssistant({
          kind: 'image', prompt: text, mode: 'image',
          text: `Here's “${text}” — rendered with ${img.name}. Ask me for a short write-up, or repost for a new version.`,
          images: [{ uri: img.uri, name: img.name, model: img.model, seed: img.seed }],
        });
        return;
      }

      setBusyFor(convId, 'Working…');
      const conv = conversations.find((c) => c.id === convId) || activeConv || { messages: [] };
      const history = (o.baseMessages || conv.messages || [])
        .concat(o.skipUserBubble ? [] : [userMsg])
        .slice(-10)
        .map((m) => {
          if (m.role === 'user') return { role: 'user', content: String(m.text || '[shared a photo]') };
          if (m.kind === 'image') return { role: 'assistant', content: `[I created an image: ${m.prompt || 'artwork'}]` };
          if (m.kind === 'error' || m.kind === 'note') return null;
          return { role: 'assistant', content: String(m.text || '') };
        })
        .filter(Boolean)
        .filter((m, i, arr) => i === 0 || arr[i - 1].role !== m.role);
      const reply = await Ai.chat(history, effMode, signal);
      pushAssistant({ kind: 'chat', text: reply });
    } catch (e) {
      fail(e);
    } finally {
      clearBusyFor(convId);
      refreshMe();
      setTimeout(() => { if (chatScrollRef.current) chatScrollRef.current.scrollToEnd({ animated: true }); }, 80);
    }
  }, [mode, attachment, conversations, activeConv, ensureConv, pushMessages, refreshMe]);

  const send = useCallback(async (rawText, opts) => {
    const text = String(rawText != null ? rawText : input).trim();
    if (busy) { stopBusy(activeId); return; }
    if (!text && !attachment) return;
    setModeMenuOpen(false);
    setView('chat');
    // Skip login: quietly try the device auto-login if we have no token yet.
    if (!Ai.getToken()) { try { await autoLogin(); } catch (e) {} }
    runGeneration(text || 'Describe this photo and suggest how I could use it.', opts || {});
  }, [busy, activeId, input, attachment, autoLogin, runGeneration]);

  const regenerateLast = () => {
    if (busy || !activeConv) return;
    const msgs = activeConv.messages;
    let userIdx = -1;
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { userIdx = i; break; }
    if (userIdx < 0) return;
    const userMsg = msgs[userIdx];
    const truncated = msgs.slice(0, userIdx + 1);
    patchConv(activeConv.id, (c) => ({ ...c, messages: c.messages.slice(0, userIdx + 1) }));
    if (!requireAuth()) return;
    runGeneration(userMsg.text || '', {
      modeOverride: userMsg.mode || 'chat',
      attachmentOverride: userMsg.attachmentUri ? { uri: userMsg.attachmentUri } : null,
      skipUserBubble: true,
      userMsg,
      convIdOverride: activeConv.id,
      baseMessages: truncated,
    });
  };

  const moreVariations = async (msg) => {
    if (busy || !msg.prompt) return;
    if (!requireAuth()) return;
    setBusyFor(activeConv.id, 'generate_image ×2…');
    try {
      const results = await Promise.all([0, 1].map(() => Ai.generateImage(msg.prompt, {})));
      patchConv(activeConv.id, (c) => ({
        ...c,
        messages: c.messages.map((m) => (m.id === msg.id
          ? Object.assign({}, m, { images: (m.images || []).concat(results.map((r) => ({ uri: r.uri, name: r.name, model: r.model, seed: r.seed }))) })
          : m)),
      }));
    } catch (e) {
      pushMessages(activeConv.id, [{ id: uid(), role: 'assistant', kind: 'error', ts: Date.now(), text: `Error: ${e.message}` }]);
      if (e && e.usageLimit) setProOpen(true);
    } finally {
      clearBusyFor(activeConv.id);
      refreshMe();
    }
  };

  const pickAttachment = async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (perm && perm.status !== 'granted') { Alert.alert('Photos', 'Allow photo access so LIX can use your picture.'); return; }
      const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.85 });
      if (!res.canceled && res.assets && res.assets[0]) {
        setAttachment({ uri: res.assets[0].uri, name: res.assets[0].fileName || 'photo' });
      }
    } catch (e) {
      Alert.alert('Photos', 'Could not open your photo library on this device.');
    }
  };

  const newChat = () => {
    const conv = { id: uid(), title: 'New session', createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
    setConversations((prev) => [conv].concat(prev));
    setActiveId(conv.id);
    setInput('');
    setAttachment(null);
    setMode('chat');
    setDrawerOpen(false);
    setView('chat');
  };

  const openConv = (id) => { setActiveId(id); setDrawerOpen(false); setView('chat'); };

  const stopListening = () => {
    const mod = loadSR();
    try { mod && mod.stop && mod.stop(); } catch (e) {}
    setListening(false);
  };
  const toggleListening = async () => {
    if (listening) { stopListening(); return; }
    setVoiceHint('');
    const mod = loadSR();
    if (mod && srAvailable !== false) {
      try {
        const perm = await mod.requestPermissionsAsync();
        if (perm && perm.granted === false) {
          setVoiceHint('Microphone permission was not granted — you can type your words below instead.');
          setListening(true);
          return;
        }
        mod.start({ lang: 'en-US', interimResults: true, continuous: true });
        setListening(true);
        return;
      } catch (e) { /* fall through to simulated listening */ }
    }
    setListening(true);
    setVoiceHint('Speech recognition is not available in this build — type or dictate with your keyboard mic below, then tap Post to LIX.');
  };
  const sendTranscript = () => {
    stopListening();
    const t = transcript.trim();
    if (!t) return;
    setTranscript('');
    send(t, { modeOverride: 'chat', attachmentOverride: attachment });
  };

  const markWelcomeSeen = useCallback(async () => {
    setWelcomeSeen(true);
    try { await AsyncStorage.setItem(WELCOME_KEY, '1'); } catch (e) {}
  }, []);

  const applyAuth = async (d, notice) => {
    await Ai.saveToken(d.token);
    setUser(d.user || null);
    setAuthNotice(notice || '');
    await refreshMe();
    setView('chat');
  };
  const doLogout = async () => {
    await Ai.apiLogout();
    setUser(null);
    setUsage(null);
    setDrawerOpen(false);
    setView('home');
  };

  const usageLine = usage
    ? `${usage.used.chat}/${usage.limits.chat} msgs · ${usage.used.image}/${usage.limits.image} images`
    : user ? 'starter plan' : 'signed out';

  // ---------- OpenCode-style chrome ----------
  const topBar = (
    <View style={styles.topBar}>
      <IconBtn icon="menu" size={25} color="#ffffff" onPress={() => setDrawerOpen(true)} />
      <Pressable onPress={() => setProOpen(true)} style={styles.topCenter} accessibilityLabel="Model — LIX-4o">
        <Text style={styles.topTitle} numberOfLines={1}>{activeConv ? activeConv.title : 'New session'}</Text>
        <Pressable
          style={styles.statusRow}
          onPress={() => { if (serverStatus === 'offline') reconnect().catch(() => {}); else setProOpen(true); }}
          accessibilityLabel={serverStatus === 'offline' ? 'Server not found — tap to retry' : 'Model — LIX-4o'}
        >
          <View
            style={[
              styles.statusDot,
              {
                backgroundColor: busy ? '#ffffff' : serverStatus === 'offline' ? '#f87171' : serverStatus === 'searching' ? '#facc15' : serverStatus === 'online' ? COLORS.green : '#8a8a8a',
                opacity: busy || serverStatus !== 'idle' ? 1 : 0.55,
              },
            ]}
          />
          <Text style={styles.statusTxt}>
            LIX-4o · {busy ? 'working' : serverStatus === 'searching' ? 'finding server…' : serverStatus === 'offline' ? 'offline · tap to retry' : 'ready'}
          </Text>
        </Pressable>
      </Pressable>
      <View style={{ flexDirection: 'row' }}>
        <IconBtn icon="mic" size={24} color="#ffffff" onPress={() => { stopListening(); setView('voice'); }} />
        <IconBtn icon="create" size={24} color="#ffffff" onPress={newChat} />
      </View>
    </View>
  );

  const attachChip = attachment ? (
    <View style={styles.attachChip}>
      <RNImage source={{ uri: attachment.uri }} style={styles.attachThumb} />
      <Text style={styles.attachName} numberOfLines={1}>{attachment.name || 'photo'}</Text>
      <Pressable onPress={() => setAttachment(null)} hitSlop={8}>
        <Ionicons name="close-circle" size={22} color="#ffffff" />
      </Pressable>
    </View>
  ) : null;

  const modeMenu = modeMenuOpen ? (
    <View style={styles.modeMenu}>
      {MODES.map((md) => (
        <Pressable key={md.id} onPress={() => { setMode(md.id); setModeMenuOpen(false); }} style={styles.modeMenuRow}>
          <ModeIcon md={md} size={21} />
          <Text style={styles.modeMenuTxt}>{md.label}</Text>
          {mode === md.id ? <Ionicons name="checkmark" size={20} color="#ffffff" /> : null}
        </Pressable>
      ))}
    </View>
  ) : null;

  const renderComposerBox = (placeholder) => {
    const canSend = !!input.trim() || !!attachment || busy;
    return (
      <View>
        {modeMenu}
        <View style={styles.composerBox}>
          {attachChip}
          <TextInput
            ref={inputRef}
            value={input}
            onChangeText={setInput}
            placeholder={placeholder || 'Ask anything…'}
            placeholderTextColor="#9a9a9a"
            multiline
            style={styles.composerInput}
            onSubmitEditing={(e) => { if (!e.nativeEvent.shiftKey) send(); }}
          />
          <View style={styles.composerRow}>
            <Pressable onPress={pickAttachment} style={styles.plusBtn} accessibilityLabel="Attach photo">
              <Ionicons name="add" size={23} color="#ffffff" />
            </Pressable>
            <Pressable onPress={() => setModeMenuOpen(!modeMenuOpen)} style={styles.modePill} accessibilityLabel="Choose mode">
              <ModeIcon md={modeMeta} size={18} animate={busy} />
              <Text style={styles.modePillTxt}>{modeMeta.label}</Text>
              <Ionicons name="chevron-down" size={15} color="#c9c9c9" />
            </Pressable>
            <View style={{ flex: 1 }} />
            <Text style={styles.composerModel}>LIX-4o</Text>
            <Pressable onPress={() => canSend && send()} style={[styles.sendBtn, !canSend && styles.sendBtnOff, busy && styles.sendBtnStop]} accessibilityLabel={busy ? 'Stop' : 'Send'}>
              <Ionicons name={busy ? 'square' : 'arrow-up'} size={busy ? 14 : 21} color={canSend && !busy ? '#000' : busy ? '#fff' : '#9a9a9a'} />
            </Pressable>
          </View>
        </View>
      </View>
    );
  };

  const suggestionChip = (icon, label, onPress, color) => (
    <Pressable key={label} onPress={onPress} style={styles.suggestChip}>
      <Ionicons name={icon} size={20} color={color} />
      <Text style={styles.suggestTxt}>{label}</Text>
    </Pressable>
  );

  const renderHome = () => (
    <SafeAreaView style={styles.screen} edges={['top', 'left', 'right']}>
      {topBar}
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={styles.homeContent} keyboardShouldPersistTaps="handled">
          <Text style={styles.eyebrow}>BLUBRANDS AI</Text>
          <Text style={styles.greeting}>What do you want to build?</Text>
          {renderComposerBox('Ask anything…')}
          <View style={styles.chipsRow}>
            {suggestionChip('sparkles', 'Surprise me', () => send(SURPRISES[Math.floor(Math.random() * SURPRISES.length)]), '#ffffff')}
            {suggestionChip('image', 'Create image', () => { setMode('image'); setInput('Create an image of '); inputRef.current && inputRef.current.focus(); }, '#ffffff')}
            {suggestionChip('document-text', 'Summarise', () => { setMode('summarise'); setInput('Summarise this text: '); inputRef.current && inputRef.current.focus(); }, '#ffffff')}
            {suggestionChip('bulb', 'Generate ideas', () => { setMode('ideas'); setInput('Give me fresh ideas for '); inputRef.current && inputRef.current.focus(); }, '#ffffff')}
          </View>

          <Pressable style={styles.proBanner} onPress={() => setProOpen(true)}>
            <Ionicons name="flash" size={20} color="#ffffff" />
            <Text style={styles.proBannerTxt}>Unlock more features with Pro</Text>
            <Ionicons name="chevron-forward" size={17} color="#c9c9c9" />
          </Pressable>

          {conversations.length > 0 && (
            <View style={{ marginTop: 24 }}>
              <Text style={styles.sectionLabel}>Recent sessions</Text>
              {conversations.slice(0, 3).map((c) => (
                <Pressable key={c.id} onPress={() => openConv(c.id)} style={styles.recentRow}>
                  <ChatIcon size={26} animate={!!busyMap[c.id]} />
                  <Text style={styles.recentTitle} numberOfLines={1}>{c.title}</Text>
                  {busyMap[c.id] ? null : <Text style={styles.recentTime}>{timeLabel(c.updatedAt || c.createdAt)}</Text>}
                </Pressable>
              ))}
            </View>
          )}

          <Text style={styles.disclaimer}>{user ? `${user.name || user.email} · ${usageLine}` : 'Guest mode · auto sign-in on send'}</Text>
          {!user && (
            <Pressable onPress={() => setView('auth')} style={styles.signInLink}>
              <Text style={styles.signInLinkTxt}>Sign in</Text>
            </Pressable>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );

  const focusComposer = () => { if (inputRef.current) inputRef.current.focus(); };

  // Responsive sizes so nothing overflows on small phones.
  const tileSize = Math.max(82, Math.min(128, (winW - 72) * 0.37));
  const bigImgH = Math.max(195, Math.min(310, winW * 0.72));

  // OpenCode-style tool-call panel for generated/edited images.
  const renderImageTool = (m) => {
    const first = m.images[0] || {};
    const toolName = m.prompt && /\b(edit|change|replace|remove|retouch|modify|update|swap|erase|fix|enhance|restyle|adjust|transform)\b/i.test(m.prompt) ? 'edit_image' : 'generate_image';
    return (
      <View style={styles.toolPanel}>
        <View style={styles.toolHead}>
          <Ionicons name="construct" size={18} color="#ffffff" />
          <Text style={styles.toolName} numberOfLines={1}>
            {toolName} <Text style={styles.toolArg}>· {first.name || m.prompt || 'image'}</Text>
          </Text>
          <View style={styles.statusDot} />
          <Text style={styles.toolDone}>done</Text>
        </View>
        {m.images.length > 1 ? (
          <View style={styles.tilesRow}>
            {m.images.slice(0, 3).map((im, i) => (
              <Pressable key={i} onPress={() => setLightbox(im.uri)} style={[styles.tile, { width: tileSize, height: tileSize }, i === 1 && styles.tileMid, i === 2 && styles.tileLast]}>
                <Image source={{ uri: im.uri }} style={styles.tileImg} contentFit="cover" />
              </Pressable>
            ))}
          </View>
        ) : (
          <Pressable onPress={() => setLightbox(m.images[0].uri)}>
            <Image source={{ uri: m.images[0].uri }} style={[styles.bigImage, { height: bigImgH }]} contentFit="cover" />
          </Pressable>
        )}
      </View>
    );
  };

  const renderMessage = (m, idx) => {
    const isUser = m.role === 'user';
    const isLastAssistant = !isUser && idx === messages.length - 1;

    if (isUser) {
      return (
        <View key={m.id} style={styles.userBlockWrap}>
          <View style={styles.userBlock}>
            <Text style={styles.userLabel}>YOU{m.ts ? ' · ' + timeLabel(m.ts) : ''}</Text>
            {!!m.attachmentUri && (
              <Image source={{ uri: m.attachmentUri }} style={styles.userImage} contentFit="cover" />
            )}
            {!!m.text && <Text style={styles.userTxt}>{m.text}</Text>}
          </View>
        </View>
      );
    }

    return (
      <View key={m.id} style={styles.assistantWrap}>
        <View style={styles.assistantHead}>
          <AvatarDot size={24} />
          <Text style={styles.postName}>LIX</Text>
          <Text style={styles.postMeta}>{m.ts ? timeLabel(m.ts) : ''}</Text>
        </View>

        {m.kind === 'note' ? (
          <Text style={styles.noteTxt}>{m.text}</Text>
        ) : m.kind === 'error' ? (
          <Text style={styles.errorTxt}>{m.text}</Text>
        ) : (
          <>
            {!!m.images && m.images.length > 0 && renderImageTool(m)}
            {!!m.text && <Text style={styles.assistantTxt}>{m.text}</Text>}
            {!!m.text && (
              <View style={{ marginTop: 10 }}>
                <WaveBubble text={m.text} seedKey={m.id} />
              </View>
            )}
            <MessageActions
              text={m.text || m.prompt || ''}
              onRegenerate={regenerateLast}
              canRegenerate={isLastAssistant && !busy}
              onReply={focusComposer}
            />
            {m.kind === 'image' && m.images && m.images.length === 1 && (
              <Pressable onPress={() => moreVariations(m)} style={styles.variationsBtn} disabled={busy}>
                <Ionicons name="images" size={18} color="#ffffff" />
                <Text style={styles.variationsTxt}>generate 2 more variations</Text>
              </Pressable>
            )}
          </>
        )}
      </View>
    );
  };

  const renderChat = () => (
    <SafeAreaView style={styles.screen} edges={['top', 'left', 'right']}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        {topBar}
        <ScrollView
          ref={chatScrollRef}
          contentContainerStyle={styles.chatContent}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => { if (chatScrollRef.current) chatScrollRef.current.scrollToEnd({ animated: false }); }}
        >
          <View style={styles.chatColumn}>
            {messages.length === 0 ? (
              <View style={styles.assistantWrap}>
                <View style={styles.assistantHead}>
                  <AvatarDot size={24} />
                  <Text style={styles.postName}>LIX</Text>
                  <Text style={styles.postMeta}>now</Text>
                </View>
                <Text style={styles.assistantTxt}>How can I help you?</Text>
                <MessageActions text="How can I help you?" canRegenerate={false} onReply={focusComposer} />
              </View>
            ) : messages.map(renderMessage)}

            {busy && (/generate_image|editing image/.test(busyLabel) ? (
              <View style={styles.assistantWrap}>
                <View style={styles.assistantHead}>
                  <AvatarDot size={24} />
                  <Text style={styles.postName}>LIX</Text>
                  <Text style={styles.postMeta}>now</Text>
                </View>
                <SkeletonImage imageHeight={bigImgH} />
                <View style={styles.busyRow}>
                  <ChatIcon size={42} animate />
                  <Text style={styles.busyTxt}>{busyLabel}</Text>
                </View>
              </View>
            ) : (
              <View style={styles.busyRow}>
                <ChatIcon size={42} animate />
                <Text style={styles.busyTxt}>{busyLabel}</Text>
              </View>
            ))}
          </View>
        </ScrollView>

        <View style={styles.chatComposerWrap}>
          <View style={styles.chatColumn}>
            {renderComposerBox(mode === 'image' ? 'Describe the image…' : mode === 'summarise' ? 'Paste text to summarise…' : 'Ask anything…')}
            <Text style={styles.disclaimer}>LIX can make mistakes · {user ? usageLine : 'guest mode'}</Text>
          </View>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );

  const renderVoice = () => (
    <SafeAreaView style={styles.screen} edges={['top', 'left', 'right']}>
      <View style={styles.topBar}>
        <IconBtn icon="close" size={26} color="#ffffff" onPress={() => { stopListening(); setView('home'); }} />
        <Text style={styles.topTitle}>Speaking to LIX</Text>
        <IconBtn icon="document-text" size={24} color="#ffffff" onPress={() => { stopListening(); setView('chat'); }} />
      </View>
      <ScrollView contentContainerStyle={styles.voiceContent} keyboardShouldPersistTaps="handled">
        <Text style={styles.voiceSub}>{listening ? 'listening… speak now' : 'say it — i’ll take notes'}</Text>
        <Pressable onPress={toggleListening} style={{ alignSelf: 'center', marginTop: 28 }}>
          <Orb active={listening} size={Math.min(230, winW * 0.64, winH * 0.32)} />
        </Pressable>

        <TextInput
          value={transcript}
          onChangeText={setTranscript}
          placeholder="Hey, I’m trying to write something powerful for my portfolio — not too formal, but still confident. Can you help with that?"
          placeholderTextColor="#9a9a9a"
          multiline
          style={[styles.transcript, { minHeight: winH < 700 ? 72 : 110 }]}
        />
        {!!voiceHint && <Text style={styles.voiceHint}>{voiceHint}</Text>}
        {srAvailable === false && !voiceHint && (
          <Text style={styles.voiceHint}>Tip: you can also type above — your keyboard mic works too.</Text>
        )}

        {transcript.trim() ? (
          <Pressable onPress={sendTranscript} style={styles.sendToLix}>
            <Text style={styles.sendToLixTxt}>Post to LIX</Text>
          </Pressable>
        ) : null}
      </ScrollView>

      <View style={styles.voiceBottom}>
        <Pressable onPress={async () => { await pickAttachment(); stopListening(); setView('chat'); }} style={styles.voiceSideBtn} accessibilityLabel="Attach photo">
          <Ionicons name="image" size={24} color="#ffffff" />
        </Pressable>
        <Pressable onPress={toggleListening} style={styles.micRing} accessibilityLabel={listening ? 'Stop listening' : 'Start listening'}>
          <View style={styles.micCenter}>
            <Ionicons name={listening ? 'stop' : 'mic'} size={29} color="#000" />
          </View>
        </Pressable>
        <Pressable onPress={() => { stopListening(); if (transcript.trim()) sendTranscript(); else setView('home'); }} style={styles.voiceSideBtn} accessibilityLabel="Close voice">
          <Ionicons name="close" size={25} color="#ffffff" />
        </Pressable>
      </View>
      <Text style={styles.voiceFoot}>{transcript.trim() ? 'tap ✕ or Post to LIX when you’re done speaking' : 'tap the orb or mic, then speak'}</Text>
    </SafeAreaView>
  );

  const renderAuth = () => <AuthView key={authTab} initialTab={authTab} onBack={() => setView(user ? 'chat' : 'home')} onDone={applyAuth} notice={authNotice} />;

  const renderSettings = () => (
    <SafeAreaView style={styles.screen} edges={['top', 'left', 'right']}>
      <View style={styles.topBar}>
        <IconBtn icon="arrow-back" size={24} color="#ffffff" onPress={() => setView('home')} />
        <Text style={styles.topTitle}>Settings</Text>
        <View style={{ width: 36 }} />
      </View>
      <ScrollView contentContainerStyle={styles.settingsContent} keyboardShouldPersistTaps="handled">
        <View style={styles.settingsCard}>
          <Text style={[styles.fieldLabel, { marginTop: 0 }]}>Server</Text>
          <Text style={styles.fieldValue}>
            {serverStatus === 'online'
              ? `Connected · ${Ai.getBaseUrl()}`
              : serverStatus === 'searching'
                ? 'Looking for LIX on your Wi-Fi…'
                : serverStatus === 'offline'
                  ? 'Not found on this Wi-Fi yet.'
                  : Ai.getBaseUrl()}
          </Text>
          <Pressable style={[styles.primaryBtn, { marginTop: 12, paddingVertical: 14 }]} onPress={findServer}>
            <Text style={styles.primaryBtnTxt}>{serverStatus === 'searching' ? 'Searching…' : 'Find server automatically'}</Text>
          </Pressable>
          <Text style={[styles.fieldValue, { marginTop: 10, fontSize: 12.5, lineHeight: 18, color: '#9a9a9a' }]}>
            LIX finds your server on its own and reconnects when your Wi-Fi changes. Only use the box below to force a specific address.
          </Text>
          <TextInput
            value={baseUrl}
            onChangeText={setBaseUrl}
            placeholder="Manual address (optional)"
            placeholderTextColor="#9a9a9a"
            style={[styles.authField, { marginTop: 12 }]}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            onSubmitEditing={saveServerUrl}
          />
          <Pressable style={[styles.ghostBtn, { marginTop: 10, paddingVertical: 14 }]} onPress={saveServerUrl}>
            <Text style={styles.ghostBtnTxt}>Use this address</Text>
          </Pressable>

          <Text style={styles.fieldLabel}>Chat model</Text>
          <Text style={styles.fieldValue}>{Ai.CHAT_MODEL} (fallback openai-fast) · Images auto-routed per task</Text>
          <Text style={styles.fieldLabel}>Voice input</Text>
          <Text style={styles.fieldValue}>
            {srAvailable ? 'Speech recognition available on this device.' : 'Not available in this build (Expo Go) — type or use your keyboard mic on the voice screen. A dev build enables live dictation.'}
          </Text>

          {!!settingsMsg && <Text style={styles.settingsMsg}>{settingsMsg}</Text>}

          <Pressable
            style={[styles.ghostBtn, { marginTop: 18 }]}
            onPress={testConnection}
          >
            <Text style={styles.ghostBtnTxt}>Test connection</Text>
          </Pressable>
        </View>

        <View style={styles.settingsCard}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            {user ? <UserAvatar name={user.name} size={36} /> : <AvatarDot size={36} />}
            <View style={{ flex: 1 }}>
              <Text style={styles.settingsName}>{user ? (user.name || user.email) : 'Not signed in'}</Text>
              <Text style={styles.settingsSub} numberOfLines={1}>{user ? `${user.email} · ${usageLine}` : 'Sign in to use LIX AI generation'}</Text>
            </View>
          </View>
          {user ? (
            <Pressable style={[styles.ghostBtn, { marginTop: 14 }]} onPress={doLogout}>
              <Text style={styles.ghostBtnTxt}>Sign out</Text>
            </Pressable>
          ) : (
            <Pressable style={[styles.primaryBtn, { marginTop: 14 }]} onPress={() => setView('auth')}>
              <Text style={styles.primaryBtnTxt}>Sign in / Create account</Text>
            </Pressable>
          )}
          <Pressable style={styles.proBanner} onPress={() => setProOpen(true)}>
            <Ionicons name="flash" size={20} color="#ffffff" />
            <Text style={styles.proBannerTxt}>Unlock more features with Pro</Text>
            <Ionicons name="chevron-forward" size={17} color="#c9c9c9" />
          </Pressable>
          <Pressable
            style={[styles.ghostBtn, { marginTop: 12 }]}
            onPress={async () => {
              try { await AsyncStorage.removeItem(WELCOME_KEY); } catch (e) {}
              setWelcomeSeen(false);
              setView('welcome');
            }}
          >
            <Text style={styles.ghostBtnTxt}>Show welcome screen again</Text>
          </Pressable>
        </View>

        {!!debugError && (
          <View style={styles.settingsCard}>
            <Text style={styles.fieldLabel}>Diagnostics — last error</Text>
            <ScrollView style={{ maxHeight: 240 }} nestedScrollEnabled>
              <Text style={styles.debugTxt}>{debugError}</Text>
            </ScrollView>
            <Pressable
              style={[styles.ghostBtn, { marginTop: 14 }]}
              onPress={async () => {
                setDebugError('');
                try { await AsyncStorage.removeItem('lix_last_error'); } catch (e) {}
              }}
            >
              <Text style={styles.ghostBtnTxt}>Clear diagnostics</Text>
            </Pressable>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );

  // OpenCode-style session sidebar.
  const renderDrawer = () => {
    if (!drawerOpen) return null;
    const q = drawerQuery.trim().toLowerCase();
    const filtered = q ? conversations.filter((c) => String(c.title || '').toLowerCase().includes(q)) : conversations;
    return (
      <View style={styles.drawerOverlay}>
        <View style={[styles.drawer, { paddingTop: insets.top + 20 }]}>
          <View style={styles.drawerSearch}>
            <Ionicons name="search" size={19} color="#c9c9c9" />
            <TextInput
              value={drawerQuery}
              onChangeText={setDrawerQuery}
              placeholder="Search sessions"
              placeholderTextColor="#9a9a9a"
              style={styles.drawerSearchInput}
            />
          </View>

          <Pressable style={styles.newSessionBtn} onPress={newChat}>
            <Ionicons name="add" size={21} color="#ffffff" />
            <Text style={styles.newSessionTxt}>New session</Text>
            <View style={{ flex: 1 }} />
            <Text style={styles.kbdHint}>⌘N</Text>
          </Pressable>

          <Pressable style={styles.drawerRow} onPress={() => { setDrawerOpen(false); stopListening(); setView('voice'); }}>
            <Ionicons name="mic" size={21} color="#ffffff" />
            <Text style={styles.drawerRowTxt}>Voice mode</Text>
          </Pressable>

          <Text style={styles.drawerLabel}>Sessions</Text>
          <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
            {filtered.length === 0 ? (
              <Text style={styles.drawerEmpty}>{q ? 'No sessions match your search.' : 'No sessions yet — ask LIX anything.'}</Text>
            ) : filtered.map((c) => (
              <Pressable key={c.id} onPress={() => openConv(c.id)} style={[styles.convRow, c.id === activeId && styles.convRowOn]}>
                <Text style={styles.convTitle} numberOfLines={1}>{c.title}</Text>
                {busyMap[c.id] ? <ChatIcon size={22} animate /> : <Text style={styles.convDate}>{timeLabel(c.updatedAt || c.createdAt)}</Text>}
              </Pressable>
            ))}
          </ScrollView>

          <View style={styles.drawerUser}>
            <Pressable onPress={() => { setDrawerOpen(false); setView(user ? 'settings' : 'auth'); }} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
              {user ? <UserAvatar name={user.name} size={32} /> : <AvatarDot size={32} />}
              <View style={{ flex: 1 }}>
                <Text style={styles.drawerName} numberOfLines={1}>{user ? (user.name || user.email) : 'Sign in'}</Text>
                <Text style={styles.drawerSub} numberOfLines={1}>{user ? usageLine : 'guest mode'}</Text>
              </View>
            </Pressable>
            <IconBtn icon="settings" size={23} color="#ffffff" onPress={() => { setDrawerOpen(false); setView('settings'); }} />
          </View>
          <Pressable style={styles.drawerRow} onPress={() => { setDrawerOpen(false); setProOpen(true); }}>
            <Ionicons name="flash" size={20} color="#ffffff" />
            <Text style={styles.drawerRowTxt}>Unlock more features with Pro</Text>
          </Pressable>
          {user ? (
            <Pressable style={styles.drawerRow} onPress={doLogout}>
              <Ionicons name="log-out" size={21} color="#ffffff" />
              <Text style={styles.drawerRowTxt}>Sign out</Text>
            </Pressable>
          ) : null}
        </View>
        <Pressable style={{ flex: 1 }} onPress={() => setDrawerOpen(false)} />
      </View>
    );
  };

  return (
    <View style={{ flex: 1 }}>
      <StatusBar style="light" />
      {!loaded ? (
        <View style={styles.bootWrap}>
          <AvatarDot size={64} />
          <Text style={styles.bootTxt}>LIX</Text>
          <ActivityIndicator size="small" color="#9a9a9a" style={{ marginTop: 18 }} />
        </View>
      ) : (
        <>
          {view === 'welcome' && (
            <WelcomeView
              onCreate={async () => { await markWelcomeSeen(); setView('home'); }}
              onSignIn={async () => { await markWelcomeSeen(); setAuthTab('login'); setView('auth'); }}
              onSkip={async () => { await markWelcomeSeen(); setView('home'); }}
            />
          )}
          {view === 'home' && <SlideIn>{renderHome()}</SlideIn>}
          {view === 'chat' && <SlideIn>{renderChat()}</SlideIn>}
          {view === 'voice' && <SlideIn>{renderVoice()}</SlideIn>}
          {view === 'auth' && <SlideIn>{renderAuth()}</SlideIn>}
          {view === 'settings' && <SlideIn>{renderSettings()}</SlideIn>}
          {renderDrawer()}
        </>
      )}

        <Modal visible={proOpen} transparent animationType="slide" onRequestClose={() => setProOpen(false)}>
          <Pressable style={styles.modalBackdrop} onPress={() => setProOpen(false)}>
            <Pressable style={styles.proSheet} onPress={() => {}}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Ionicons name="flash" size={23} color="#ffffff" />
                <Text style={styles.proTitle}>LIX-4o · Unlock Pro</Text>
              </View>
              <Text style={styles.proBody}>
                Starter (free): 30 messages · 8 images · 3 videos per day.{'\n\n'}
                Paid: 600 messages · 150 images · 40 videos per day.{'\n\n'}
                Plans via Paynow on the Blubrands website: Creator $9 · Studio $19. Upgrade there with the same account email, then sign back in here — your Paid plan applies instantly.
              </Text>
              <Text style={styles.proUsage}>{usage ? usageLine : ''}</Text>
              <Pressable style={styles.primaryBtn} onPress={() => setProOpen(false)}>
                <Text style={styles.primaryBtnTxt}>Got it</Text>
              </Pressable>
            </Pressable>
          </Pressable>
        </Modal>

        <Modal visible={!!lightbox} transparent animationType="fade" onRequestClose={() => setLightbox(null)}>
          <View style={styles.lightbox}>
            {!!lightbox && <Image source={{ uri: lightbox }} style={{ width: '100%', height: '100%' }} contentFit="contain" />}
            <Pressable style={[styles.lightboxClose, { top: insets.top + 16 }]} onPress={() => setLightbox(null)}>
              <Ionicons name="close" size={28} color="#fff" />
            </Pressable>
          </View>
        </Modal>
    </View>
  );
}

// First-run welcome page for new users — onboarding carousel like the reference:
// Skip › top-right, visual mock up top, bold headline + pager dots, pill Continue.
function WelcomeView({ onCreate, onSignIn, onSkip }) {
  const { width, height } = useWindowDimensions();
  const [page, setPage] = useState(0);
  // Auto-slide every 3.2s (looping); manual Continue resets the timer via [page].
  useEffect(() => {
    const t = setTimeout(() => setPage((p) => (p + 1) % 3), 3200);
    return () => clearTimeout(t);
  }, [page]);
  const mockW = Math.min(330, width - 56);
  const last = page === 2;

  const composerMock = (
    <View style={{ width: mockW, alignItems: 'center' }}>
      <View style={[styles.mockCardBack, { transform: [{ rotate: '-7deg' }] }]} />
      <View style={styles.mockCard}>
        <Text style={styles.mockText}>Make a poster for my coffee shop and write the caption</Text>
        <View style={styles.mockRow}>
          <View style={styles.mockPlus}><Ionicons name="add" size={17} color="#ffffff" /></View>
          <View style={styles.mockPill}><Text style={styles.mockPillTxt}>Auto</Text><Ionicons name="chevron-forward" size={12} color="#c9c9c9" /></View>
          <View style={{ flex: 1 }} />
          <View style={styles.mockSend}><Ionicons name="arrow-up" size={16} color="#000000" /></View>
        </View>
      </View>
    </View>
  );

  const stackMock = (
    <View style={{ width: mockW, height: 210, alignItems: 'center', justifyContent: 'center' }}>
      <View style={[styles.mockStackCard, { transform: [{ rotate: '-8deg' }], top: 8, backgroundColor: '#1c1c1c' }]} />
      <View style={[styles.mockStackCard, { transform: [{ rotate: '6deg' }], top: 34, backgroundColor: '#222222' }]} />
      <View style={[styles.mockStackCard, { transform: [{ rotate: '-2deg' }], top: 62, backgroundColor: '#2a2a2a' }]}>
        <View style={styles.mockRow}>
          <View style={styles.mockTile}><Ionicons name="image" size={22} color="#ffffff" /></View>
          <View style={{ flex: 1, gap: 8 }}>
            <View style={[styles.mockLine, { width: '72%' }]} />
            <View style={[styles.mockLine, { width: '48%' }]} />
          </View>
          <Ionicons name="mic" size={20} color="#ffffff" />
        </View>
      </View>
    </View>
  );

  const gridMock = (
    <View style={{ alignItems: 'center' }}>
      <View style={styles.mockGrid}>
        {['chat', 'image', 'mic', 'document-text', 'bulb', 'sparkles'].map((ic) => (
          <View key={ic} style={styles.mockTileBig}>
            {ic === 'chat' ? <ChatIcon size={36} /> : <Ionicons name={ic} size={26} color="#ffffff" />}
          </View>
        ))}
      </View>
      <View style={styles.mockBadge}><Text style={styles.mockBadgeTxt}>All in one place</Text></View>
    </View>
  );

  const pages = [
    { visual: composerMock, title: 'Chat, create and write with LIX' },
    { visual: stackMock, title: 'Images, voice and ideas built in' },
    { visual: gridMock, title: 'Everything you need: chat, images, voice and more…' },
  ];

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: '#000000' }]} edges={['top', 'left', 'right', 'bottom']}>
      <FrostedBg />
      <View style={styles.welcomeTopRow}>
        <View style={{ width: 72 }} />
        <Pressable onPress={onSkip} hitSlop={12} style={styles.skipBtn}>
          <Text style={styles.skipTxt}>Skip</Text>
          <Ionicons name="chevron-forward" size={15} color="#ffffff" />
        </Pressable>
      </View>

      <SlideIn key={'v' + page} style={styles.welcomeVisual}>{pages[page].visual}</SlideIn>

      <View style={styles.welcomeBottom}>
        <SlideIn key={'t' + page} fill={false}>
          <Text style={styles.welcomeTitle}>{pages[page].title}</Text>
        </SlideIn>
        <View style={styles.pagerDots}>
          {[0, 1, 2].map((i) => (
            <View key={i} style={[styles.pagerDot, i === page && styles.pagerDotOn]} />
          ))}
        </View>
        <Pressable onPress={() => (last ? onCreate() : setPage(page + 1))} style={styles.continueBtn}>
          <Text style={styles.continueTxt}>{last ? 'Get started' : 'Continue'}</Text>
        </Pressable>
        <Pressable onPress={onSignIn} hitSlop={10} style={{ alignSelf: 'center', marginTop: 16 }}>
          <Text style={styles.signInTxt}>I already have an account</Text>
        </Pressable>
        <Text style={styles.welcomeFoot}>Free Starter plan · 30 messages + 8 images a day</Text>
      </View>
      <View style={{ height: Math.max(height * 0.012, 4) }} />
    </SafeAreaView>
  );
}

function AuthView({ onBack, onDone, notice, initialTab }) {
  const [tab, setTab] = useState(initialTab === 'register' ? 'register' : 'login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState(notice || '');
  const [busyLocal, setBusyLocal] = useState(false);

  const submit = async () => {
    setErr('');
    if (!/\S+@\S+\.\S+/.test(email)) { setErr('Enter a valid email address.'); return; }
    if (password.length < 6) { setErr('Password must be at least 6 characters.'); return; }
    setBusyLocal(true);
    try {
      const d = tab === 'login'
        ? await Ai.apiLogin(email.trim(), password)
        : await Ai.apiRegister(name.trim() || email.split('@')[0], email.trim(), password);
      await onDone(d, tab === 'login'
        ? `Signed in as ${d.user.name || d.user.email} — LIX AI unlocked.`
        : 'Account created — Starter plan active (30 messages + 8 images a day).');
    } catch (e) {
      setErr(e.message);
    } finally { setBusyLocal(false); }
  };

  return (
    <SafeAreaView style={styles.screen} edges={['top', 'left', 'right']}>
      <View style={styles.topBar}>
        <IconBtn icon="arrow-back" size={24} color="#ffffff" onPress={onBack} />
        <Text style={styles.topTitle}>Account</Text>
        <View style={{ width: 36 }} />
      </View>
      <ScrollView contentContainerStyle={styles.authContent} keyboardShouldPersistTaps="handled">
        <View style={styles.authCard}>
          <Text style={styles.authTitle}>{tab === 'login' ? 'Welcome back' : 'Create your account'}</Text>
          <Text style={styles.authSub}>One Blubrands account for the web studio and this app. Starter is free — 30 messages and 8 images a day.</Text>

          <View style={styles.segment}>
            <Pressable style={[styles.segmentBtn, tab === 'login' && styles.segmentOn]} onPress={() => setTab('login')}>
              <Text style={[styles.segmentTxt, tab === 'login' && { color: '#ffffff' }]}>Log in</Text>
            </Pressable>
            <Pressable style={[styles.segmentBtn, tab === 'register' && styles.segmentOn]} onPress={() => setTab('register')}>
              <Text style={[styles.segmentTxt, tab === 'register' && { color: '#ffffff' }]}>Sign up</Text>
            </Pressable>
          </View>

          {!!err && <Text style={styles.authErr}>{err}</Text>}

          {tab === 'register' && (
            <TextInput value={name} onChangeText={setName} placeholder="Full name" placeholderTextColor="#9a9a9a" style={styles.authField} autoCapitalize="words" />
          )}
          <TextInput value={email} onChangeText={setEmail} placeholder="Email address" placeholderTextColor="#9a9a9a" style={styles.authField} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
          <TextInput value={password} onChangeText={setPassword} placeholder="Password (min 6 characters)" placeholderTextColor="#9a9a9a" style={styles.authField} secureTextEntry autoComplete="password" onSubmitEditing={submit} />

          <Pressable style={[styles.primaryBtn, { marginTop: 18, opacity: busyLocal ? 0.6 : 1 }]} onPress={submit} disabled={busyLocal}>
            {busyLocal ? <ActivityIndicator color="#000" size="small" /> : <Text style={styles.primaryBtnTxt}>{tab === 'login' ? 'Log in' : 'Create account'}</Text>}
          </Pressable>
          <Text style={styles.authNote}>Generation is counted per account by our server — the same limits as the website.</Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ErrorBoundary>
        <AppShell />
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000000' },

  // OpenCode top bar: session title + mono status line
  topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12 },
  topTitle: { fontSize: 15.5, fontWeight: '700', color: '#ffffff', textAlign: 'center' },
  topCenter: { flex: 1, alignItems: 'center', paddingHorizontal: 4 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 2 },
  statusDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#ffffff' },
  statusTxt: { fontFamily: MONO, fontSize: 11.5, fontWeight: '700', color: '#ababab' },

  // Home / new session
  homeContent: { paddingHorizontal: 24, paddingTop: 52, paddingBottom: 36, width: '100%', maxWidth: 760, alignSelf: 'center' },
  eyebrow: { fontFamily: MONO, fontSize: 11.5, fontWeight: '700', letterSpacing: 2, color: '#ababab', textAlign: 'center', marginBottom: 14 },
  greeting: { fontSize: 29, fontWeight: '800', color: '#ffffff', textAlign: 'center', marginBottom: 28 },
  chipsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 14, justifyContent: 'center' },
  suggestChip: {
    flexDirection: 'row', alignItems: 'center', gap: 7, borderWidth: 0, borderColor: '#2a2a2a',
    borderRadius: 999, paddingVertical: 11, paddingHorizontal: 16, backgroundColor: '#151515',
  },
  suggestTxt: { fontFamily: MONO, fontSize: 13, fontWeight: '700', color: '#f2f2f2' },
  proBanner: {
    flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#151515',
    borderWidth: 0, borderColor: '#424242', borderRadius: 999,
    paddingVertical: 16, paddingHorizontal: 18, marginTop: 24,
  },
  proBannerTxt: { flex: 1, fontSize: 15, fontWeight: '700', color: '#ffffff' },
  sectionLabel: { fontFamily: MONO, fontSize: 10.5, letterSpacing: 1.4, textTransform: 'uppercase', color: '#ababab', marginBottom: 8 },
  recentRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#151515',
    borderWidth: 0, borderColor: '#333333', borderRadius: 999, paddingVertical: 14, paddingHorizontal: 16, marginBottom: 10,
  },
  recentTitle: { flex: 1, fontSize: 14.5, fontWeight: '600', color: '#f2f2f2' },
  recentTime: { fontFamily: MONO, fontSize: 12, fontWeight: '700', color: '#ababab' },
  disclaimer: { fontFamily: MONO, textAlign: 'center', fontSize: 11.5, color: '#9a9a9a', marginTop: 16 },
  signInLink: { alignSelf: 'center', marginTop: 8 },
  signInLinkTxt: { fontSize: 13, fontWeight: '600', color: '#ffffff', textDecorationLine: 'underline' },

  // Composer (OpenCode input box)
  composerBox: {
    backgroundColor: '#181818', borderRadius: 28, borderWidth: 0, borderColor: '#4a4a4a',
    paddingHorizontal: 16, paddingTop: 14, paddingBottom: 12,
  },
  composerInput: { fontSize: 16.5, lineHeight: 24, fontWeight: '500', color: '#ffffff', maxHeight: 130, minHeight: 28, paddingHorizontal: 4 },
  composerRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 12 },
  plusBtn: {
    width: 36, height: 36, borderRadius: 999, borderWidth: 0, borderColor: '#4a4a4a',
    alignItems: 'center', justifyContent: 'center', backgroundColor: '#212121',
  },
  modePill: {
    flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 0, borderColor: '#4a4a4a',
    borderRadius: 999, paddingVertical: 10, paddingHorizontal: 13, backgroundColor: '#212121',
  },
  modePillTxt: { fontFamily: MONO, fontSize: 12.5, fontWeight: '700', color: '#c9c9c9' },
  composerModel: { fontFamily: MONO, fontSize: 12, fontWeight: '700', color: '#9a9a9a', marginRight: 4 },
  sendBtn: { width: 38, height: 38, borderRadius: 999, backgroundColor: '#ffffff', alignItems: 'center', justifyContent: 'center' },
  sendBtnOff: { backgroundColor: '#424242' },
  sendBtnStop: { backgroundColor: '#b91c1c' },
  modeMenu: {
    backgroundColor: '#202020', borderWidth: 0, borderColor: '#4a4a4a', borderRadius: 24,
    paddingVertical: 6, marginBottom: 8, alignSelf: 'flex-start',
  },
  modeMenuRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14, paddingHorizontal: 18, minWidth: 215 },
  modeMenuTxt: { flex: 1, fontFamily: MONO, fontSize: 14, fontWeight: '700', color: '#f2f2f2' },
  attachChip: {
    flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'flex-start',
    backgroundColor: '#212121', borderWidth: 0, borderColor: '#4a4a4a',
    borderRadius: 999, paddingVertical: 9, paddingHorizontal: 14, marginBottom: 12,
  },
  attachThumb: { width: 32, height: 32, borderRadius: 8 },
  attachName: { fontFamily: MONO, fontSize: 12.5, fontWeight: '700', color: '#f2f2f2', maxWidth: 190 },

  // Chat messages
  chatContent: { paddingHorizontal: 22, paddingTop: 20, paddingBottom: 22 },
  chatColumn: { width: '100%', maxWidth: 760, alignSelf: 'center' },
  chatComposerWrap: { paddingHorizontal: 18, paddingBottom: 10, paddingTop: 8, backgroundColor: '#000000' },
  userBlockWrap: { marginBottom: 28 },
  userBlock: { backgroundColor: '#202020', borderWidth: 0, borderColor: '#424242', borderRadius: 28, padding: 19 },
  userLabel: { fontFamily: MONO, fontSize: 11, fontWeight: '700', letterSpacing: 1.2, color: '#ababab', marginBottom: 10 },
  userTxt: { fontSize: 16, lineHeight: 24, fontWeight: '500', color: '#ffffff' },
  userImage: { width: 190, height: 190, borderRadius: 999, marginBottom: 10 },
  assistantWrap: { marginBottom: 34, width: '100%' },
  assistantHead: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  postName: { fontSize: 15, fontWeight: '800', color: '#ffffff' },
  postMeta: { fontFamily: MONO, fontSize: 12, fontWeight: '700', color: '#ababab' },
  assistantTxt: { fontSize: 16, lineHeight: 25, fontWeight: '500', color: '#f5f5f5' },
  noteTxt: { fontSize: 14, color: '#b8b8b8', fontStyle: 'italic' },
  errorTxt: { fontFamily: MONO, fontSize: 13.5, fontWeight: '700', lineHeight: 21, color: '#f87171' },
  skelLine: { height: 12, borderRadius: 999, backgroundColor: '#404040' },
  busyRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 24 },
  busyTxt: { fontFamily: MONO, fontSize: 13, fontWeight: '700', color: '#b8b8b8' },
  variationsBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 16 },
  variationsTxt: { fontFamily: MONO, fontSize: 12.5, fontWeight: '700', color: '#c9c9c9' },

  // Tool-call panel (images)
  toolPanel: { backgroundColor: '#151515', borderWidth: 0, borderColor: '#424242', borderRadius: 28, overflow: 'hidden', marginBottom: 16, maxWidth: 440 },
  toolHead: { flexDirection: 'row', alignItems: 'center', gap: 9, paddingHorizontal: 16, paddingVertical: 13, borderBottomWidth: 0, borderBottomColor: '#333333' },
  toolName: { flex: 1, fontFamily: MONO, fontSize: 12.5, fontWeight: '700', color: '#c9c9c9' },
  toolArg: { color: '#ababab' },
  toolDone: { fontFamily: MONO, fontSize: 11.5, fontWeight: '700', color: '#ffffff' },
  bigImage: { width: '100%', height: 310, backgroundColor: '#202020' },
  tilesRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 14, paddingLeft: 14 },
  tile: {
    width: 124, height: 124, borderRadius: 24, overflow: 'hidden', backgroundColor: '#202020',
    transform: [{ rotate: '-4deg' }], marginLeft: 0,
  },
  tileMid: { transform: [{ rotate: '2deg' }], marginLeft: -20, zIndex: 2 },
  tileLast: { transform: [{ rotate: '5deg' }], marginLeft: -20, zIndex: 3 },
  tileImg: { width: '100%', height: '100%' },

  // Voice
  voiceContent: { paddingHorizontal: 28, paddingTop: 14, alignItems: 'stretch' },
  voiceSub: { fontFamily: MONO, textAlign: 'center', fontSize: 12.5, fontWeight: '700', color: '#ababab' },
  transcript: { fontSize: 17, lineHeight: 26, fontWeight: '500', color: '#ffffff', minHeight: 110, marginTop: 28 },
  voiceHint: { fontFamily: MONO, fontSize: 12, fontWeight: '700', lineHeight: 19, color: '#ababab', marginTop: 12 },
  sendToLix: {
    backgroundColor: '#ffffff', borderRadius: 999, paddingVertical: 16, paddingHorizontal: 32,
    marginTop: 24, alignSelf: 'center',
  },
  sendToLixTxt: { color: '#000', fontSize: 15.5, fontWeight: '800' },
  voiceBottom: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 38, paddingVertical: 16 },
  voiceSideBtn: {
    width: 54, height: 54, borderRadius: 999, backgroundColor: '#232323',
    borderWidth: 0, borderColor: '#4a4a4a', alignItems: 'center', justifyContent: 'center',
  },
  micRing: {
    width: 88, height: 88, borderRadius: 44, backgroundColor: '#151515',
    borderWidth: 0, borderColor: '#4a4a4a',
    alignItems: 'center', justifyContent: 'center',
  },
  micCenter: { width: 66, height: 66, borderRadius: 33, backgroundColor: '#ffffff', alignItems: 'center', justifyContent: 'center' },
  voiceFoot: { fontFamily: MONO, textAlign: 'center', fontSize: 11.5, fontWeight: '700', color: '#9a9a9a', paddingBottom: 18 },

  // Sidebar (OpenCode sessions)
  drawerOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, flexDirection: 'row', backgroundColor: 'rgba(0,0,0,0.6)', zIndex: 50 },
  drawer: { width: '86%', maxWidth: 340, backgroundColor: '#0f0f0f', borderRightWidth: 0, borderRightColor: '#333333', paddingTop: 20, paddingHorizontal: 18, paddingBottom: 20 },
  drawerSearch: {
    flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#1c1c1c',
    borderWidth: 0, borderColor: '#424242', borderRadius: 999,
    paddingHorizontal: 18, paddingVertical: 15, marginBottom: 16,
  },
  drawerSearchInput: { flex: 1, fontSize: 15.5, fontWeight: '500', color: '#ffffff', paddingVertical: 3 },
  newSessionBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#202020',
    borderWidth: 0, borderColor: '#4a4a4a', borderRadius: 999,
    paddingVertical: 14, paddingHorizontal: 16, marginBottom: 10,
  },
  newSessionTxt: { fontSize: 15, fontWeight: '700', color: '#ffffff' },
  kbdHint: { fontFamily: MONO, fontSize: 11.5, fontWeight: '700', color: '#9a9a9a' },
  drawerRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13, paddingHorizontal: 10, borderRadius: 999 },
  drawerRowTxt: { fontSize: 15, fontWeight: '500', color: '#f2f2f2' },
  drawerLabel: { fontFamily: MONO, fontSize: 11, fontWeight: '700', letterSpacing: 1.4, textTransform: 'uppercase', color: '#ababab', marginTop: 22, marginBottom: 10, paddingHorizontal: 10 },
  drawerEmpty: { fontFamily: MONO, fontSize: 12.5, fontWeight: '700', lineHeight: 19, color: '#ababab', paddingVertical: 14, paddingHorizontal: 10 },
  convRow: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 999, paddingVertical: 14, paddingHorizontal: 13, marginBottom: 4 },
  convRowOn: { backgroundColor: '#2a2a2a' },
  convTitle: { flex: 1, fontSize: 14.5, fontWeight: '500', color: '#f2f2f2' },
  convDate: { fontFamily: MONO, fontSize: 11.5, fontWeight: '700', color: '#9a9a9a' },
  drawerName: { fontSize: 15, fontWeight: '800', color: '#ffffff' },
  drawerSub: { fontFamily: MONO, fontSize: 11.5, fontWeight: '700', color: '#ababab', marginTop: 3 },
  drawerUser: {
    flexDirection: 'row', alignItems: 'center', gap: 4, borderTopWidth: 0, borderTopColor: '#333333',
    paddingTop: 16, marginTop: 12,
  },

  // auth / settings
  authContent: { paddingHorizontal: 24, paddingTop: 34, paddingBottom: 36, width: '100%', maxWidth: 480, alignSelf: 'center' },
  authCard: { backgroundColor: '#151515', borderWidth: 0, borderColor: '#424242', borderRadius: 28, padding: 27 },
  authTitle: { fontSize: 25, fontWeight: '800', color: '#ffffff' },
  authSub: { fontSize: 14.5, lineHeight: 22, color: '#b8b8b8', marginTop: 10 },
  segment: { flexDirection: 'row', backgroundColor: '#080808', borderWidth: 0, borderColor: '#424242', borderRadius: 999, padding: 3, marginTop: 20 },
  segmentBtn: { flex: 1, borderRadius: 8, paddingVertical: 12, alignItems: 'center' },
  segmentOn: { backgroundColor: '#2a2a2a' },
  segmentTxt: { fontSize: 13.5, fontWeight: '600', color: '#b8b8b8' },
  authField: {
    backgroundColor: '#080808', borderWidth: 0, borderColor: '#424242', borderRadius: 999,
    paddingHorizontal: 18, paddingVertical: 16, fontSize: 15.5, fontWeight: '500', color: '#ffffff', marginTop: 14,
  },
  authErr: { fontFamily: MONO, color: '#f87171', fontSize: 13, fontWeight: '700', lineHeight: 20, marginTop: 14 },
  authNote: { fontFamily: MONO, textAlign: 'center', fontSize: 11.5, fontWeight: '700', lineHeight: 18, color: '#9a9a9a', marginTop: 18 },
  settingsContent: { paddingHorizontal: 22, paddingTop: 16, paddingBottom: 32, gap: 18, width: '100%', maxWidth: 760, alignSelf: 'center' },
  settingsCard: {
    backgroundColor: '#151515', borderRadius: 28, padding: 24,
    borderWidth: 0, borderColor: '#424242',
  },
  fieldLabel: { fontFamily: MONO, fontSize: 11.5, fontWeight: '700', letterSpacing: 1.3, textTransform: 'uppercase', color: '#b8b8b8', marginTop: 20, marginBottom: 10 },
  field: {
    backgroundColor: '#080808', borderWidth: 0, borderColor: '#424242', borderRadius: 24,
    paddingHorizontal: 17, paddingVertical: 15, fontSize: 14.5, fontWeight: '500', color: '#ffffff',
  },
  fieldHint: { fontSize: 13, lineHeight: 20, color: '#a8a8a8', marginTop: 10 },
  fieldValue: { fontSize: 14.5, lineHeight: 22, color: '#f2f2f2' },
  settingsMsg: { fontFamily: MONO, fontSize: 13, fontWeight: '700', lineHeight: 20, color: '#ffffff', marginTop: 14 },
  debugTxt: { fontFamily: MONO, fontSize: 11, lineHeight: 17, color: '#f87171' },
  settingsName: { fontSize: 16.5, fontWeight: '800', color: '#ffffff' },
  settingsSub: { fontFamily: MONO, fontSize: 12, fontWeight: '700', color: '#ababab', marginTop: 3 },
  primaryBtn: { backgroundColor: '#ffffff', borderRadius: 999, paddingVertical: 17, alignItems: 'center', justifyContent: 'center' },
  primaryBtnTxt: { color: '#000', fontSize: 15, fontWeight: '800' },
  ghostBtn: { borderRadius: 999, paddingVertical: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: '#232323' },
  ghostBtnTxt: { color: '#ffffff', fontSize: 15, fontWeight: '700' },

  // modals
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', justifyContent: 'flex-end' },
  proSheet: { backgroundColor: '#181818', borderTopWidth: 0, borderTopColor: '#4a4a4a', borderTopLeftRadius: 18, borderTopRightRadius: 18, padding: 27, paddingBottom: 40 },
  proTitle: { fontSize: 19, fontWeight: '800', color: '#ffffff' },
  proBody: { fontSize: 15, lineHeight: 24, color: '#c9c9c9', marginTop: 14, marginBottom: 12 },
  proUsage: { fontFamily: MONO, fontSize: 12.5, fontWeight: '700', color: '#ababab', marginBottom: 20 },
  lightbox: { flex: 1, backgroundColor: '#000', justifyContent: 'center' },
  lightboxClose: { position: 'absolute', top: 52, right: 20, width: 46, height: 46, borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.18)', alignItems: 'center', justifyContent: 'center' },

  // boot / welcome onboarding (reference style: black, borderless, pill buttons)
  bootWrap: { flex: 1, backgroundColor: '#000000', alignItems: 'center', justifyContent: 'center' },
  bootTxt: { fontFamily: MONO, fontSize: 15, fontWeight: '800', letterSpacing: 3, color: '#ffffff', marginTop: 18 },
  welcomeTopRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 22, paddingTop: 8, paddingBottom: 2 },
  skipBtn: { width: 72, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 2 },
  skipTxt: { fontSize: 15, fontWeight: '600', color: '#ffffff' },
  welcomeVisual: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24, minHeight: 200 },
  welcomeBottom: { paddingHorizontal: 26, paddingBottom: 10, width: '100%', maxWidth: 520, alignSelf: 'center' },
  welcomeTitle: { fontSize: 30, lineHeight: 37, fontWeight: '800', color: '#ffffff', textAlign: 'left', maxWidth: 360 },
  pagerDots: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 18, marginBottom: 22 },
  pagerDot: { width: 7, height: 7, borderRadius: 999, backgroundColor: '#3d3d3d' },
  pagerDotOn: { width: 20, backgroundColor: '#ffffff' },
  continueBtn: { backgroundColor: '#ffffff', borderRadius: 999, height: 56, alignItems: 'center', justifyContent: 'center' },
  continueTxt: { color: '#000000', fontSize: 16.5, fontWeight: '700' },
  signInTxt: { fontSize: 14.5, fontWeight: '600', color: '#ffffff' },
  welcomeFoot: { fontFamily: MONO, textAlign: 'center', fontSize: 10.5, fontWeight: '700', color: '#8a8a8a', marginTop: 14 },

  // onboarding mock visuals
  mockCardBack: { position: 'absolute', width: 250, height: 150, borderRadius: 28, backgroundColor: '#191919', top: -14 },
  mockCard: { width: '100%', backgroundColor: 'rgba(30,30,30,0.88)', borderRadius: 28, padding: 20, paddingBottom: 16 },
  mockText: { fontSize: 15.5, lineHeight: 22, fontWeight: '500', color: '#ffffff' },
  mockRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 18 },
  mockPlus: { width: 32, height: 32, borderRadius: 999, backgroundColor: '#333333', alignItems: 'center', justifyContent: 'center' },
  mockPill: { flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: '#333333', borderRadius: 999, paddingVertical: 7, paddingHorizontal: 12 },
  mockPillTxt: { fontSize: 12.5, fontWeight: '600', color: '#ffffff' },
  mockSend: { width: 34, height: 34, borderRadius: 999, backgroundColor: '#ffffff', alignItems: 'center', justifyContent: 'center' },
  mockStackCard: { position: 'absolute', width: '100%', maxWidth: 320, height: 128, borderRadius: 28, padding: 18, justifyContent: 'center' },
  mockTile: { width: 52, height: 52, borderRadius: 16, backgroundColor: '#333333', alignItems: 'center', justifyContent: 'center' },
  mockLine: { height: 9, borderRadius: 999, backgroundColor: '#3d3d3d' },
  mockGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, justifyContent: 'center', maxWidth: 270 },
  mockTileBig: { width: 62, height: 62, borderRadius: 20, backgroundColor: '#1e1e1e', alignItems: 'center', justifyContent: 'center' },
  mockBadge: { backgroundColor: '#232323', borderRadius: 999, paddingVertical: 10, paddingHorizontal: 18, marginTop: 20 },
  mockBadgeTxt: { fontSize: 14.5, fontWeight: '700', color: '#ffffff' },
});
