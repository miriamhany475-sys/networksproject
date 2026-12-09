// CSEN 503 Chat: native app (React Native via Expo). Feature: "web vs native client".
// Talks to the same server with Protocol A (WebSocket), so it chats with the web app.
// Layout follows WhatsApp: chat list → chat screen, pink instead of green.
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator, FlatList, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { Ionicons } from '@expo/vector-icons';
import { ChatEngine, authenticate, sessionStore } from './src/chat-engine';
import { C, colorFor, fmtTime, fmtListTime } from './src/theme';

const lc = (s) => String(s).toLowerCase();

// ------------------------------------------------------------------ small components
function Avatar({ name, size = 49, group }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: group ? '#a3a9ad' : colorFor(name), alignItems: 'center', justifyContent: 'center' }}>
      {group ? <Ionicons name="people" size={size * 0.55} color="#fff" /> : <Text style={{ color: '#fff', fontWeight: '600', fontSize: size * 0.4 }}>{[...(name || '?')][0].toUpperCase()}</Text>}
    </View>
  );
}

function IconBtn({ name, onPress, active = true }) {
  return (
    <Pressable onPress={onPress} hitSlop={8} style={({ pressed }) => [s.iconBtn, pressed && { backgroundColor: 'rgba(255,255,255,0.15)' }, !active && { opacity: 0.55 }]}>
      <Ionicons name={name} size={23} color="#fff" />
    </Pressable>
  );
}

function Btn({ title, onPress, outline, disabled }) {
  return (
    <Pressable onPress={onPress} disabled={disabled} style={({ pressed }) => [s.btn, outline ? s.btnOutline : s.btnPrimary, (pressed || disabled) && { opacity: 0.75 }]}>
      <Text style={[s.btnText, outline && { color: C.pink }]}>{title}</Text>
    </Pressable>
  );
}

const TICKS = { pending: ['time-outline', C.muted], sent: ['checkmark', C.muted], delivered: ['checkmark-done', C.pink], failed: ['alert-circle', C.bad] };
function Tick({ status, size = 16 }) {
  const [name, color] = TICKS[status] || TICKS.sent;
  return <Ionicons name={name} size={size} color={color} />;
}

function useEngine(engine) {
  return useSyncExternalStore(
    (cb) => engine.subscribe(cb),
    () => engine.version || 0
  );
}

// ------------------------------------------------------------------ login
function LoginScreen({ onDone }) {
  const [server, setServer] = useState('');
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    sessionStore.lastServer().then((v) => v && setServer(v));
  }, []);

  async function go(mode) {
    setBusy(true);
    setMsg('Deriving keys…');
    try {
      const addr = server.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
      await sessionStore.setLastServer(addr);
      const sess = await authenticate(addr, user.trim(), pass, mode);
      await sessionStore.save(sess);
      onDone(sess);
    } catch (e) {
      setMsg(e.status ? e.message : `Cannot reach ${server} (${e.message})`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: '#fff' }}>
      <View style={s.authBand} />
      <SafeAreaView style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={s.authScroll} keyboardShouldPersistTaps="handled">
          <View style={s.authCard}>
            <View style={s.authLogo}><Ionicons name="chatbubble-ellipses" size={34} color={C.pink} /></View>
            <Text style={s.h1}>CSEN 503 Chat</Text>
            <Text style={s.muted}>Log in or create an account to start messaging.</Text>
            <Text style={s.label}>Server address</Text>
            <TextInput style={s.input} value={server} onChangeText={setServer} placeholder="192.168.1.20:3000" placeholderTextColor="#9aa5ab" autoCapitalize="none" autoCorrect={false} keyboardType="url" />
            <Text style={s.label}>Username</Text>
            <TextInput style={s.input} value={user} onChangeText={setUser} autoCapitalize="none" autoCorrect={false} />
            <Text style={s.label}>Password</Text>
            <TextInput style={s.input} value={pass} onChangeText={setPass} secureTextEntry />
            <View style={{ gap: 10, marginTop: 20 }}>
              <Btn title="Log in" onPress={() => go('login')} disabled={busy} />
              <Btn title="Create account" outline onPress={() => go('register')} disabled={busy} />
            </View>
            {busy && <ActivityIndicator color={C.pink} style={{ marginTop: 12 }} />}
            {!!msg && <Text style={s.authMsg}>{msg}</Text>}
          </View>
        </ScrollView>
      </SafeAreaView>
    </View>
  );
}

// ------------------------------------------------------------------ chat list
function Row({ engine, ck, onOpen }) {
  const last = engine.last(ck);
  const unread = engine.unread[ck] || 0;
  const isGroup = ck.startsWith('g:');
  const title = engine.title(ck);
  const mine = last && lc(last.from) === lc(engine.me.username);
  let preview;
  if (last) preview = (mine ? '' : isGroup ? `${last.from}: ` : '') + engine.text(last).replace(/\s+/g, ' ');
  else if (isGroup) preview = 'Group created';
  else preview = engine.users.get(ck.slice(3))?.online ? 'online' : 'Tap to start chatting';
  const online = !last && !isGroup && engine.users.get(ck.slice(3))?.online;

  return (
    <Pressable onPress={() => onOpen(ck)} style={({ pressed }) => [s.row, pressed && { backgroundColor: '#f5f6f6' }]}>
      <Avatar name={title} group={isGroup} />
      <View style={s.rowMeta}>
        <View style={s.rowLine}>
          <Text style={s.rowName} numberOfLines={1}>{title}</Text>
          {!!last && <Text style={[s.rowTime, unread > 0 && { color: C.pink, fontWeight: '600' }]}>{fmtListTime(last.ts)}</Text>}
        </View>
        <View style={s.rowLine}>
          {mine && <Tick status={last.status} />}
          <Text style={[s.rowPreview, online && { color: C.ok }]} numberOfLines={1}>{preview}</Text>
          {unread > 0 && <Text style={s.badge}>{unread}</Text>}
        </View>
      </View>
    </Pressable>
  );
}

function HomeScreen({ engine, onOpen, onLogout }) {
  useEngine(engine);
  const [groupOpen, setGroupOpen] = useState(false);
  const me = lc(engine.me.username);
  const keys = [
    ...[...engine.groups.values()].map((g) => `g:${g.id}`),
    ...[...engine.users.values()].filter((u) => lc(u.username) !== me).map((u) => `dm:${lc(u.username)}`),
  ];
  const withMsgs = keys.filter((k) => engine.last(k)).sort((a, b) => engine.last(b).ts - engine.last(a).ts);
  const contacts = keys.filter((k) => !engine.last(k)).sort((a, b) => engine.title(a).localeCompare(engine.title(b)));
  const status = engine.status === 'online' ? `${engine.me.username} · online · WebSocket` : engine.status === 'connecting' ? 'connecting…' : 'offline';

  return (
    <View style={s.screen}>
      <SafeAreaView edges={['top']} style={{ backgroundColor: C.pinkDark }}>
        <View style={s.bar}>
          <View style={{ flex: 1 }}>
            <Text style={s.barTitle}>Chats</Text>
            <Text style={s.barSub}>{status}</Text>
          </View>
          <IconBtn name="person-add" onPress={() => setGroupOpen(true)} />
          <IconBtn name="log-out-outline" onPress={onLogout} />
        </View>
      </SafeAreaView>
      <ScrollView>
        {withMsgs.map((k) => <Row key={k} engine={engine} ck={k} onOpen={onOpen} />)}
        {contacts.length > 0 && withMsgs.length > 0 && <Text style={s.section}>CONTACTS</Text>}
        {contacts.map((k) => <Row key={k} engine={engine} ck={k} onOpen={onOpen} />)}
        {keys.length === 0 && <Text style={s.empty}>Nobody else has signed up yet.</Text>}
      </ScrollView>
      <NewGroup visible={groupOpen} engine={engine} onClose={() => setGroupOpen(false)} onCreated={(g) => onOpen(`g:${g.id}`)} />
    </View>
  );
}

function NewGroup({ visible, engine, onClose, onCreated }) {
  const [name, setName] = useState('');
  const [picked, setPicked] = useState({});
  const me = lc(engine.me.username);
  const users = [...engine.users.values()].filter((u) => lc(u.username) !== me);
  async function create() {
    const members = Object.keys(picked).filter((k) => picked[k]);
    if (!name.trim() || !members.length) return;
    const g = await engine.createGroup(name.trim(), members);
    setName('');
    setPicked({});
    onClose();
    onCreated(g);
  }
  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={s.sheetBg}>
        <View style={s.sheet}>
          <View style={[s.bar, s.sheetBar]}>
            <IconBtn name="close" onPress={onClose} />
            <Text style={[s.barTitle, { flex: 1 }]}>New group</Text>
          </View>
          <View style={{ padding: 16 }}>
            <Text style={s.label}>Group name</Text>
            <TextInput style={s.input} value={name} onChangeText={setName} />
            <Text style={[s.label, { color: C.pinkDark, marginTop: 16 }]}>Add members</Text>
            <ScrollView style={{ maxHeight: 300 }}>
              {users.map((u) => (
                <Pressable key={u.username} style={s.pick} onPress={() => setPicked({ ...picked, [u.username]: !picked[u.username] })}>
                  <Avatar name={u.username} size={40} />
                  <Text style={[s.rowName, { flex: 1 }]}>{u.username}</Text>
                  <Ionicons name={picked[u.username] ? 'checkbox' : 'square-outline'} size={22} color={picked[u.username] ? C.pink : C.muted} />
                </Pressable>
              ))}
            </ScrollView>
            <View style={{ marginTop: 16 }}><Btn title="Create group" onPress={create} /></View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

// ------------------------------------------------------------------ chat
function Bubble({ m, mine, first, showFrom, text }) {
  return (
    <View style={[s.msgRow, mine ? { justifyContent: 'flex-end' } : null, first && { marginTop: 8 }]}>
      {first && <View style={[s.tail, mine ? s.tailMine : s.tailTheirs]} />}
      <View style={[s.bubble, mine ? s.bubbleMine : s.bubbleTheirs, first && (mine ? { borderTopRightRadius: 0 } : { borderTopLeftRadius: 0 })]}>
        {showFrom && <Text style={[s.from, { color: colorFor(m.from) }]}>{m.from}</Text>}
        <Text style={s.bubbleText} selectable>{text}</Text>
        <View style={s.stamp}>
          {!!m.enc && <Ionicons name="lock-closed" size={10} color={C.muted} />}
          <Text style={s.stampText}>{fmtTime(m.ts)}</Text>
          {mine && <Tick status={m.status} size={15} />}
        </View>
      </View>
    </View>
  );
}

function ChatScreen({ engine, ck, onBack }) {
  useEngine(engine);
  const [text, setText] = useState('');
  const list = useRef(null);
  const msgs = engine.convs[ck] || [];
  const isGroup = ck.startsWith('g:');
  const title = engine.title(ck);
  const me = lc(engine.me.username);
  useEffect(() => {
    engine.activeConv = ck;
    engine.markRead(ck);
    return () => (engine.activeConv = null);
  }, [ck]);
  const sub = isGroup
    ? (engine.groups.get(Number(ck.slice(2)))?.members || []).map((n) => (lc(n) === me ? 'You' : n)).join(', ')
    : engine.users.get(ck.slice(3))?.online ? 'online' : 'offline';
  const e2e = engine.e2eOn(ck);

  return (
    <View style={[s.screen, { backgroundColor: C.wall }]}>
      <SafeAreaView edges={['top']} style={{ backgroundColor: C.pinkDark }}>
        <View style={[s.bar, { paddingLeft: 4 }]}>
          <IconBtn name="arrow-back" onPress={onBack} />
          <Avatar name={title} size={38} group={isGroup} />
          <View style={{ flex: 1, marginLeft: 8 }}>
            <Text style={s.barTitle} numberOfLines={1}>{title}</Text>
            <Text style={s.barSub} numberOfLines={1}>{sub}</Text>
          </View>
          <IconBtn name={e2e ? 'lock-closed' : 'lock-open-outline'} active={e2e} onPress={() => engine.toggleE2e(ck)} />
        </View>
      </SafeAreaView>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <FlatList
          ref={list}
          data={msgs}
          keyExtractor={(m) => `${m.from}:${m.cmid}`}
          contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 10 }}
          onContentSizeChange={() => list.current?.scrollToEnd({ animated: true })}
          ListHeaderComponent={
            <View style={s.notice}>
              <Ionicons name={e2e ? 'lock-closed' : 'lock-open-outline'} size={12} color="#54656f" />
              <Text style={s.noticeText}>
                {e2e ? 'Messages you send in this chat are end-to-end encrypted. The server only sees ciphertext.' : 'End-to-end encryption is off for this chat.'}
              </Text>
            </View>
          }
          renderItem={({ item: m, index }) => {
            const mine = lc(m.from) === me;
            const first = index === 0 || lc(msgs[index - 1].from) !== lc(m.from);
            return <Bubble m={m} mine={mine} first={first} showFrom={isGroup && !mine && first} text={engine.text(m)} />;
          }}
        />
        <SafeAreaView edges={['bottom']} style={{ backgroundColor: C.panel }}>
          <View style={s.composer}>
            <TextInput style={s.composerInput} value={text} onChangeText={setText} placeholder="Type a message" placeholderTextColor="#8696a0" multiline />
            <Pressable
              style={s.send}
              onPress={() => {
                engine.sendText(ck, text);
                setText('');
              }}
            >
              <Ionicons name="send" size={20} color="#fff" />
            </Pressable>
          </View>
        </SafeAreaView>
      </KeyboardAvoidingView>
    </View>
  );
}

// ------------------------------------------------------------------ root
export default function App() {
  const [session, setSession] = useState(undefined);
  const [open, setOpen] = useState(null);
  useEffect(() => {
    sessionStore.load().then(setSession);
  }, []);
  const engine = useMemo(() => (session ? new ChatEngine(session) : null), [session]);
  useEffect(() => {
    if (!engine) return;
    engine.start();
    return () => engine.stop();
  }, [engine]);

  let screen;
  if (session === undefined) screen = <View style={[s.screen, { justifyContent: 'center' }]}><ActivityIndicator color={C.pink} /></View>;
  else if (!session) screen = <LoginScreen onDone={setSession} />;
  else if (open) screen = <ChatScreen engine={engine} ck={open} onBack={() => setOpen(null)} />;
  else
    screen = (
      <HomeScreen
        engine={engine}
        onOpen={setOpen}
        onLogout={async () => {
          await sessionStore.clear();
          setOpen(null);
          setSession(null);
        }}
      />
    );
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {screen}
    </SafeAreaProvider>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#fff' },
  authBand: { position: 'absolute', top: 0, left: 0, right: 0, height: 170, backgroundColor: C.pinkDark },
  authScroll: { flexGrow: 1, padding: 16, paddingTop: 40 },
  authCard: { backgroundColor: '#fff', borderRadius: 8, padding: 24, shadowColor: '#0b141a', shadowOpacity: 0.15, shadowRadius: 10, shadowOffset: { width: 0, height: 2 }, elevation: 4 },
  authLogo: { width: 72, height: 72, borderRadius: 36, backgroundColor: C.pinkSoft, alignSelf: 'center', alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  h1: { fontSize: 24, fontWeight: '600', color: C.text, textAlign: 'center' },
  muted: { textAlign: 'center', color: C.muted, marginTop: 6, marginBottom: 8 },
  label: { color: C.muted, fontSize: 13, marginTop: 12, marginBottom: 6 },
  input: { borderWidth: 1, borderColor: '#d1d7db', borderRadius: 6, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16, color: C.text, backgroundColor: '#fff' },
  authMsg: { marginTop: 12, color: C.pinkDark, textAlign: 'center' },
  btn: { borderRadius: 24, paddingVertical: 12, alignItems: 'center' },
  btnPrimary: { backgroundColor: C.pink },
  btnOutline: { borderWidth: 1, borderColor: '#d1d7db', backgroundColor: '#fff' },
  btnText: { color: '#fff', fontWeight: '600', fontSize: 15 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 4, height: 60, paddingLeft: 16, paddingRight: 6, backgroundColor: C.pinkDark },
  barTitle: { color: '#fff', fontSize: 18, fontWeight: '600' },
  barSub: { color: 'rgba(255,255,255,0.85)', fontSize: 13 },
  iconBtn: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  section: { fontSize: 13, fontWeight: '600', color: C.pinkDark, marginTop: 14, marginBottom: 4, marginLeft: 16 },
  empty: { color: C.muted, textAlign: 'center', marginTop: 30 },
  row: { flexDirection: 'row', alignItems: 'center', paddingLeft: 14, height: 74 },
  rowMeta: { flex: 1, marginLeft: 13, height: '100%', justifyContent: 'center', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#d1d7db', paddingRight: 14 },
  rowLine: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  rowName: { flex: 1, fontSize: 17, color: C.text },
  rowTime: { fontSize: 12, color: C.muted },
  rowPreview: { flex: 1, fontSize: 14, color: C.muted, marginTop: 3 },
  badge: { backgroundColor: C.pink, color: '#fff', fontWeight: '600', fontSize: 12, minWidth: 20, textAlign: 'center', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 10, overflow: 'hidden' },
  notice: { flexDirection: 'row', gap: 6, alignSelf: 'center', maxWidth: '90%', backgroundColor: C.notice, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6, marginBottom: 6 },
  noticeText: { flexShrink: 1, color: '#54656f', fontSize: 12.5, textAlign: 'center' },
  msgRow: { flexDirection: 'row', marginTop: 2 },
  bubble: { maxWidth: '82%', paddingHorizontal: 9, paddingTop: 6, paddingBottom: 6, borderRadius: 8, shadowColor: '#0b141a', shadowOpacity: 0.12, shadowRadius: 0.5, shadowOffset: { width: 0, height: 1 }, elevation: 1 },
  bubbleMine: { backgroundColor: C.out },
  bubbleTheirs: { backgroundColor: C.in },
  tail: { position: 'absolute', top: 0, width: 0, height: 0, borderTopWidth: 12, borderStyle: 'solid' },
  tailMine: { right: -8, borderRightWidth: 9, borderRightColor: 'transparent', borderTopColor: C.out },
  tailTheirs: { left: -8, borderLeftWidth: 9, borderLeftColor: 'transparent', borderTopColor: C.in },
  from: { fontSize: 13, fontWeight: '600', marginBottom: 2 },
  bubbleText: { fontSize: 16, color: C.text, lineHeight: 21 },
  stamp: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-end', gap: 3, marginTop: 1 },
  stampText: { fontSize: 11, color: C.muted },
  composer: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 8 },
  composerInput: { flex: 1, backgroundColor: '#fff', borderRadius: 22, paddingHorizontal: 16, paddingTop: 10, paddingBottom: 10, fontSize: 16, maxHeight: 130, color: C.text },
  send: { width: 46, height: 46, borderRadius: 23, backgroundColor: C.pink, alignItems: 'center', justifyContent: 'center' },
  sheetBg: { flex: 1, backgroundColor: 'rgba(11,20,26,0.45)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: '#fff', borderTopLeftRadius: 12, borderTopRightRadius: 12, overflow: 'hidden', paddingBottom: 24 },
  sheetBar: { paddingLeft: 4 },
  pick: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.line },
});
