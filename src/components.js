import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, Pressable, StyleSheet, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import * as Speech from 'expo-speech';

// OpenCode-style dark palette (near-black panels, hairline borders,
// zinc text). Purple kept only for the LIX brand avatar + voice orb.
export const COLORS = {
  ink: '#ffffff',
  inkSoft: '#c9c9c9',
  inkFaint: '#ababab',
  purple: '#7c3aed',
  violet: '#9333ea',
  pink: '#e879f9',
  magenta: '#c026d3',
  lavenderTop: '#000000',
  lavenderMid: '#000000',
  lavenderBottom: '#000000',
  card: '#151515',
  black: '#000000',
  hairline: '#424242',
  threadLine: '#3a3a3a',
  bubble: '#232323',
  green: '#4ade80',
};

export function AvatarDot({ size = 30 }) {
  return (
    <LinearGradient
      colors={['#ffffff', '#cfcfcf', '#9a9a9a']}
      start={{ x: 0, y: 0 }}
      end={{ x: 1, y: 1 }}
      style={{ width: size, height: size, borderRadius: size / 2 }}
    />
  );
}

// The big "Speaking to LIX" orb — overlapping translucent gradient spheres,
// gently breathing (faster + larger while listening).
export function Orb({ active = false, size = 230 }) {
  const pulse = useRef(new Animated.Value(0)).current;
  const spin = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: active ? 900 : 1800, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0, duration: active ? 900 : 1800, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [active, pulse]);

  useEffect(() => {
    spin.setValue(0);
    const rot = Animated.loop(
      Animated.timing(spin, { toValue: 1, duration: active ? 9000 : 22000, easing: Easing.linear, useNativeDriver: true })
    );
    rot.start();
    return () => rot.stop();
  }, [active, spin]);

  const scale = useMemo(
    () => pulse.interpolate({ inputRange: [0, 1], outputRange: [1, active ? 1.16 : 1.08] }),
    [pulse, active]
  );
  const rotate = useMemo(
    () => spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }),
    [spin]
  );
  const r = size / 2;

  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Animated.View style={{ width: size, height: size, transform: [{ scale }, { rotate }] }}>
        <LinearGradient
          colors={['#7c3aed', '#a855f7', '#ec4899']}
          start={{ x: 0.1, y: 0 }}
          end={{ x: 0.9, y: 1 }}
          style={[styles.orbBall, { width: size * 0.82, height: size * 0.82, borderRadius: r, top: size * 0.02, left: size * 0.09, opacity: 0.95 }]}
        />
        <LinearGradient
          colors={['#c084fc', '#e879f9']}
          start={{ x: 0, y: 1 }}
          end={{ x: 1, y: 0 }}
          style={[styles.orbBall, { width: size * 0.62, height: size * 0.62, borderRadius: r, top: size * 0.3, left: size * 0.04, opacity: 0.55 }]}
        />
        <LinearGradient
          colors={['#6d28d9', '#c026d3']}
          start={{ x: 1, y: 0 }}
          end={{ x: 0, y: 1 }}
          style={[styles.orbBall, { width: size * 0.58, height: size * 0.58, borderRadius: r, top: size * 0.06, left: size * 0.4, opacity: 0.6 }]}
        />
        <LinearGradient
          colors={['#f0abfc', '#f9a8d4']}
          start={{ x: 0.3, y: 0 }}
          end={{ x: 0.7, y: 1 }}
          style={[styles.orbBall, { width: size * 0.5, height: size * 0.5, borderRadius: r, top: size * 0.48, left: size * 0.26, opacity: 0.45 }]}
        />
      </Animated.View>
    </View>
  );
}

function seededHeights(seedStr, count) {
  let h = 2166136261;
  const s = String(seedStr || 'lix');
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  const out = [];
  let x = h >>> 0;
  for (let i = 0; i < count; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    const v = x % 1000 / 1000;
    out.push(4 + Math.round(Math.abs(Math.sin(i * 0.9) * 10) + v * 12));
  }
  return out;
}

// Black audio pill from the mockup: tap ▶ and LIX reads the message aloud.
export function WaveBubble({ text, seedKey }) {
  const [playing, setPlaying] = useState(false);
  const [tick, setTick] = useState(0);
  const playingRef = useRef(false);
  const heights = seededHeights(seedKey || text, 30);

  useEffect(() => {
    playingRef.current = playing;
    if (!playing) return undefined;
    const t = setInterval(() => setTick((v) => v + 1), 140);
    return () => clearInterval(t);
  }, [playing]);

  // Only stop speech if THIS bubble started it (scrolling shouldn't kill playback).
  useEffect(() => () => { if (playingRef.current) { try { Speech.stop(); } catch (e) {} } }, []);

  const toggle = () => {
    if (playing) {
      try { Speech.stop(); } catch (e) {}
      setPlaying(false);
      return;
    }
    setPlaying(true);
    try {
      Speech.speak(String(text).replace(/[#*>`]/g, '').slice(0, 1200), {
        onDone: () => setPlaying(false),
        onStopped: () => setPlaying(false),
        onError: () => setPlaying(false),
      });
    } catch (e) { setPlaying(false); }
  };

  return (
    <Pressable onPress={toggle} style={styles.wave} accessibilityLabel={playing ? 'Stop reading aloud' : 'Listen to this reply'}>
      <View style={styles.wavePlay}>
        <Ionicons name={playing ? 'pause' : 'play'} size={18} color="#000" style={{ marginLeft: playing ? 0 : 2 }} />
      </View>
      <View style={styles.waveBars}>
        {heights.map((hgt, i) => {
          const lit = playing && (i % 30) === (tick % 30);
          const bh = lit ? Math.min(24, hgt + 6) : hgt;
          return <View key={i} style={[styles.bar, { height: bh, opacity: playing ? (lit ? 1 : 0.55) : 0.85 }]} />;
        })}
      </View>
    </Pressable>
  );
}

// The chat/thinking bubble from the reference: filled dark pill with three
// dots (first highlighted) and a two-dot droplet tail at the bottom-left.
export function ChatIcon({ size = 32, animate = false }) {
  const dot = Math.max(3, size * 0.17);
  const gap = size * 0.13;
  const driver = useRef(new Animated.Value(0)).current;

  // While working, the three dots pulse in sequence like a typing loader.
  useEffect(() => {
    if (!animate) return undefined;
    driver.setValue(0);
    const loop = Animated.loop(
      Animated.timing(driver, { toValue: 1, duration: 1150, easing: Easing.linear, useNativeDriver: true })
    );
    loop.start();
    return () => { loop.stop(); driver.setValue(0); };
  }, [animate, driver]);

  // Memoized interpolations (created once): creating them during render
  // corrupts RN's Animated node graph ("forEach of null" in flushValue).
  const pulses = useMemo(
    () =>
      [0, 1, 2].map((i) => {
        const s = i / 3;
        const e = (i + 1) / 3;
        const mid = (s + e) / 2;
        return {
          scale: driver.interpolate({ inputRange: [s, mid, e], outputRange: [0.72, 1.4, 0.72], extrapolate: 'clamp' }),
          opacity: driver.interpolate({ inputRange: [s, mid, e], outputRange: [0.35, 1, 0.35], extrapolate: 'clamp' }),
        };
      }),
    [driver]
  );
  const pulseFor = (i) => pulses[i];
  const dotColors = ['#ffffff', '#9a9a9a', '#6e6e6e'];

  return (
    <View style={{ width: size, height: size * 0.74, alignItems: 'center', justifyContent: 'center' }}>
      <View
        style={{
          width: size,
          height: size * 0.64,
          borderRadius: 999,
          backgroundColor: '#3d3d3d',
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap,
        }}
      >
        {dotColors.map((c, i) => {
          const p = animate ? pulseFor(i) : null;
          return (
            <Animated.View
              key={i}
              style={{
                width: dot,
                height: dot,
                borderRadius: 999,
                backgroundColor: c,
                opacity: animate ? p.opacity : 1,
                transform: [{ scale: animate ? p.scale : 1 }],
              }}
            />
          );
        })}
      </View>
      <View
        style={{
          position: 'absolute',
          left: size * 0.03,
          bottom: size * 0.03,
          width: size * 0.2,
          height: size * 0.2,
          borderRadius: 999,
          backgroundColor: '#3d3d3d',
        }}
      />
      <View
        style={{
          position: 'absolute',
          left: -size * 0.07,
          bottom: -size * 0.05,
          width: size * 0.11,
          height: size * 0.11,
          borderRadius: 999,
          backgroundColor: '#555555',
        }}
      />
    </View>
  );
}

// Threads-style action row: heart · comment · repost (regenerate) · share (copy).
export function MessageActions({ text, onRegenerate, canRegenerate, onReply }) {
  const [liked, setLiked] = useState(false);
  const [copied, setCopied] = useState(false);

  const share = async () => {
    try {
      const Clipboard = require('expo-clipboard');
      await Clipboard.setStringAsync(String(text || ''));
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch (e) {}
  };

  return (
    <View style={styles.actions}>
      <Pressable onPress={() => setLiked(!liked)} hitSlop={8} accessibilityLabel={liked ? 'Unlike' : 'Like'}>
        <Ionicons name={liked ? 'heart' : 'heart-outline'} size={24} color={liked ? '#ffffff' : '#d9d9d9'} />
      </Pressable>
      <Pressable onPress={onReply} hitSlop={8} accessibilityLabel="Reply">
        <ChatIcon size={32} />
      </Pressable>
      <Pressable
        onPress={canRegenerate ? onRegenerate : undefined}
        hitSlop={8}
        accessibilityLabel="Repost — regenerate"
        style={{ opacity: canRegenerate ? 1 : 0.35 }}
      >
        <Ionicons name="repeat" size={25} color="#e8e8e8" />
      </Pressable>
      <Pressable onPress={share} hitSlop={8} accessibilityLabel="Share — copy text">
        <Ionicons name={copied ? 'checkmark' : 'paper-plane'} size={23} color={copied ? '#ffffff' : '#e8e8e8'} />
      </Pressable>
      {copied ? <Text style={styles.actionTxt}>Copied</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  orbBall: { position: 'absolute' },
  wave: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#232323',
    borderRadius: 999,
    paddingVertical: 13,
    paddingHorizontal: 16,
    alignSelf: 'flex-start',
    maxWidth: '92%',
  },
  wavePlay: {
    width: 34, height: 34, borderRadius: 999,
    backgroundColor: '#ffffff',
    alignItems: 'center', justifyContent: 'center',
    marginRight: 10,
  },
  waveBars: { flexDirection: 'row', alignItems: 'center', height: 26 },
  bar: { width: 3, borderRadius: 2, backgroundColor: '#f2f2f2', marginRight: 3 },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 24, marginTop: 14 },
  actionTxt: { fontSize: 13.5, fontWeight: '600', color: COLORS.inkSoft },
});
