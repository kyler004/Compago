import type { Locale, SubmissionPayload } from '@compago/schema-engine';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { FlatList, Pressable, SafeAreaView, StyleSheet, Switch, Text, View } from 'react-native';
import { DynamicFormRunner } from './src/components/DynamicFormRunner';
import {
  autosaveDraft,
  listLocalForms,
  listOutboxSubmissions,
  queueSubmissionForSync,
  type LocalFormVersionRow,
  type OutboxSubmissionRow,
} from './src/storage/localDb';
import type { FormSchema } from '@compago/schema-engine';

type Tab = 'forms' | 'outbox' | 'settings';

function createClientUuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export default function App() {
  const [tab, setTab] = useState<Tab>('forms');
  const [locale, setLocale] = useState<Locale>('fr');
  const [deferMediaOn2G, setDeferMediaOn2G] = useState(true);
  const [forms, setForms] = useState<Array<LocalFormVersionRow & { schema: FormSchema }>>([]);
  const [activeForm, setActiveForm] = useState<(LocalFormVersionRow & { schema: FormSchema }) | null>(null);
  const [draftId, setDraftId] = useState<string>(() => createClientUuid());
  const [outbox, setOutbox] = useState<OutboxSubmissionRow[]>([]);

  const reloadLocalState = async () => {
    const [loadedForms, loadedOutbox] = await Promise.all([
      listLocalForms(),
      listOutboxSubmissions(),
    ]);
    setForms(loadedForms);
    setOutbox(loadedOutbox);
  };

  useEffect(() => {
    void reloadLocalState();
  }, []);

  const handleQueueSubmit = async (id: string, payload: SubmissionPayload) => {
    if (!activeForm) return;
    await queueSubmissionForSync({
      id,
      projectId: activeForm.projectId,
      formId: activeForm.formId,
      formVersionId: activeForm.formVersionId,
      payload,
    });
    setActiveForm(null);
    setDraftId(createClientUuid());
    await reloadLocalState();
    setTab('outbox');
  };

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="dark" />
      <View style={styles.header}>
        <Text style={styles.headerTitle}>Compago Field</Text>
        <Text style={styles.headerSub}>
          {locale === 'fr' ? 'Collecte hors-ligne 2G/3G' : '2G/3G Offline Collector'}
        </Text>
      </View>

      <View style={styles.tabs}>
        {(['forms', 'outbox', 'settings'] as const).map((t) => (
          <Pressable
            key={t}
            style={[styles.tabBtn, tab === t && styles.tabBtnActive]}
            onPress={() => {
              setActiveForm(null);
              setTab(t);
            }}
          >
            <Text style={[styles.tabText, tab === t && styles.tabTextActive]}>
              {t === 'forms'
                ? locale === 'fr'
                  ? 'Formulaires'
                  : 'Forms'
                : t === 'outbox'
                  ? `${locale === 'fr' ? 'File' : 'Outbox'} (${outbox.length})`
                  : locale === 'fr'
                    ? 'Réglages'
                    : 'Settings'}
            </Text>
          </Pressable>
        ))}
      </View>

      {tab === 'forms' && !activeForm && (
        <FlatList
          data={forms}
          keyExtractor={(item) => item.formVersionId}
          contentContainerStyle={styles.list}
          renderItem={({ item }) => (
            <Pressable
              style={styles.card}
              onPress={() => {
                setDraftId(createClientUuid());
                setActiveForm(item);
              }}
            >
              <Text style={styles.cardTitle}>
                {item.schema.title[locale] ?? item.schema.title.en}
              </Text>
              <Text style={styles.cardMeta}>
                {item.formSlug} · v{item.versionNumber} · sha256:{item.schemaHash.slice(0, 10)}
              </Text>
            </Pressable>
          )}
        />
      )}

      {tab === 'forms' && activeForm && (
        <DynamicFormRunner
          schema={activeForm.schema}
          locale={locale}
          draftId={draftId}
          onAutosave={(id, payload) => autosaveDraft(id, activeForm.formVersionId, payload)}
          onQueueSubmit={handleQueueSubmit}
        />
      )}

      {tab === 'outbox' && (
        <FlatList
          data={outbox}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.list}
          ListEmptyComponent={
            <Text style={styles.emptyText}>
              {locale === 'fr' ? 'Aucune soumission en attente.' : 'No queued offline submissions.'}
            </Text>
          }
          renderItem={({ item }) => (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>{item.id.slice(0, 12)}…</Text>
              <Text style={styles.cardMeta}>
                Status: {item.status} · Captured: {item.capturedAt}
              </Text>
            </View>
          )}
        />
      )}

      {tab === 'settings' && (
        <View style={styles.list}>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>
              {locale === 'fr' ? 'Langue / Language' : 'Language / Langue'}
            </Text>
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              <Pressable
                style={[styles.tabBtn, locale === 'fr' && styles.tabBtnActive]}
                onPress={() => setLocale('fr')}
              >
                <Text style={styles.tabText}>Français</Text>
              </Pressable>
              <Pressable
                style={[styles.tabBtn, locale === 'en' && styles.tabBtnActive]}
                onPress={() => setLocale('en')}
              >
                <Text style={styles.tabText}>English</Text>
              </Pressable>
            </View>
          </View>

          <View style={styles.card}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <Text style={styles.cardTitle}>
                {locale === 'fr'
                  ? 'Mode 2G : différer les photos sur Wi-Fi'
                  : '2G Mode: defer photos until Wi-Fi'}
              </Text>
              <Switch value={deferMediaOn2G} onValueChange={setDeferMediaOn2G} />
            </View>
            <Text style={styles.cardMeta}>
              {locale === 'fr'
                ? 'Les réponses JSON sont envoyées immédiatement en 2G ; les fichiers sont repris par blocs tus dès que le réseau le permet.'
                : 'Lightweight JSON answers sync immediately on 2G; photos upload via resumable tus chunks later.'}
            </Text>
          </View>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#f5f4f0' },
  header: { backgroundColor: '#ffffff', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderColor: '#dcd8ce' },
  headerTitle: { fontSize: 18, fontWeight: '700', color: '#141b24' },
  headerSub: { fontSize: 12, color: '#687385' },
  tabs: { flexDirection: 'row', gap: 8, padding: 12, backgroundColor: '#ffffff', borderBottomWidth: 1, borderColor: '#dcd8ce' },
  tabBtn: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: '#dcd8ce' },
  tabBtnActive: { backgroundColor: '#e8f3ee', borderColor: '#0f5c43' },
  tabText: { fontWeight: '600', color: '#4a5568' },
  tabTextActive: { color: '#0f5c43' },
  list: { padding: 16, gap: 10 },
  card: { backgroundColor: '#ffffff', padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#dcd8ce' },
  cardTitle: { fontSize: 15, fontWeight: '700', color: '#141b24' },
  cardMeta: { fontSize: 12, color: '#687385', marginTop: 4 },
  emptyText: { textAlign: 'center', color: '#687385', marginTop: 32 },
});
