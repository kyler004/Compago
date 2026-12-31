import {
  isNodeRelevant,
  validateSubmissionPayload,
  type FormNode,
  type FormSchema,
  type Locale,
  type SubmissionPayload,
  type ValidationIssue,
} from '@compago/schema-engine';
import * as Location from 'expo-location';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

export function DynamicFormRunner({
  schema,
  locale,
  draftId,
  initialPayload,
  onAutosave,
  onQueueSubmit,
}: {
  schema: FormSchema;
  locale: Locale;
  draftId: string;
  initialPayload?: SubmissionPayload;
  onAutosave: (draftId: string, payload: SubmissionPayload) => Promise<void>;
  onQueueSubmit: (draftId: string, payload: SubmissionPayload) => Promise<void>;
}) {
  const [payload, setPayload] = useState<SubmissionPayload>(initialPayload ?? {});
  const [issues, setIssues] = useState<ValidationIssue[]>([]);

  const updateField = (fieldId: string, value: unknown) => {
    const next = { ...payload, [fieldId]: value };
    setPayload(next);
    void onAutosave(draftId, next);
  };

  const captureGps = async (fieldId: string) => {
    const perm = await Location.requestForegroundPermissionsAsync();
    if (perm.status !== 'granted') return;
    const pos = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    });
    updateField(fieldId, {
      lat: pos.coords.latitude,
      lon: pos.coords.longitude,
      alt: pos.coords.altitude ?? undefined,
      accuracy: pos.coords.accuracy ?? undefined,
    });
  };

  const handleQueue = async () => {
    const validation = validateSubmissionPayload(schema, payload);
    if (!validation.valid) {
      setIssues(validation.issues);
      return;
    }
    setIssues([]);
    await onQueueSubmit(draftId, validation.computedPayload);
  };

  const renderNode = (node: FormNode) => {
    if (!isNodeRelevant(node.relevant, payload)) return null;
    const label = node.label[locale] ?? node.label.en;
    const fieldError = issues.find((i) => i.fieldId === node.fieldId);

    if (node.type === 'select_one' && node.options) {
      const current = payload[node.fieldId];
      return (
        <View key={node.id} style={styles.fieldBlock}>
          <Text style={styles.label}>{label}</Text>
          {node.options.map((opt) => {
            const active = current === opt.value;
            return (
              <Pressable
                key={opt.value}
                style={[styles.choiceBtn, active && styles.choiceBtnActive]}
                onPress={() => updateField(node.fieldId, opt.value)}
              >
                <Text style={[styles.choiceText, active && styles.choiceTextActive]}>
                  {opt.label[locale] ?? opt.label.en}
                </Text>
              </Pressable>
            );
          })}
          {fieldError && (
            <Text style={styles.errorText}>{fieldError.message[locale] ?? fieldError.message.en}</Text>
          )}
        </View>
      );
    }

    if (node.type === 'geopoint') {
      const gp = payload[node.fieldId] as { lat: number; lon: number; accuracy?: number } | undefined;
      return (
        <View key={node.id} style={styles.fieldBlock}>
          <Text style={styles.label}>{label}</Text>
          <Pressable style={styles.secondaryBtn} onPress={() => void captureGps(node.fieldId)}>
            <Text style={styles.secondaryBtnText}>
              {gp
                ? `${gp.lat.toFixed(5)}, ${gp.lon.toFixed(5)} (±${Math.round(gp.accuracy ?? 0)}m)`
                : locale === 'fr'
                  ? 'Capturer coordonnées GPS'
                  : 'Capture GPS Coordinates'}
            </Text>
          </Pressable>
          {fieldError && (
            <Text style={styles.errorText}>{fieldError.message[locale] ?? fieldError.message.en}</Text>
          )}
        </View>
      );
    }

    if (node.type === 'repeat_group') {
      const rows = (Array.isArray(payload[node.fieldId]) ? payload[node.fieldId] : []) as Array<
        Record<string, unknown>
      >;
      return (
        <View key={node.id} style={styles.fieldBlock}>
          <Text style={styles.label}>
            {label} ({rows.length})
          </Text>
          <Pressable
            style={styles.secondaryBtn}
            onPress={() =>
              updateField(node.fieldId, [
                ...rows,
                { flow_liters_per_min: 10, outlet_condition: 'good' },
              ])
            }
          >
            <Text style={styles.secondaryBtnText}>
              + {locale === 'fr' ? 'Ajouter une entrée' : 'Add repeat entry'}
            </Text>
          </Pressable>
          {fieldError && (
            <Text style={styles.errorText}>{fieldError.message[locale] ?? fieldError.message.en}</Text>
          )}
        </View>
      );
    }

    if (node.type === 'text' || node.type === 'textarea' || node.type === 'integer' || node.type === 'decimal') {
      const val = payload[node.fieldId];
      const numeric = node.type === 'integer' || node.type === 'decimal';
      return (
        <View key={node.id} style={styles.fieldBlock}>
          <Text style={styles.label}>{label}</Text>
          <TextInput
            style={styles.input}
            keyboardType={numeric ? 'numeric' : 'default'}
            value={val !== undefined ? String(val) : ''}
            onChangeText={(txt) =>
              updateField(node.fieldId, numeric && txt !== '' ? Number(txt) : txt)
            }
          />
          {fieldError && (
            <Text style={styles.errorText}>{fieldError.message[locale] ?? fieldError.message.en}</Text>
          )}
        </View>
      );
    }

    return null;
  };

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>{schema.title[locale] ?? schema.title.en}</Text>
      {schema.nodes.map(renderNode)}
      <Pressable style={styles.submitBtn} onPress={() => void handleQueue()}>
        <Text style={styles.submitBtnText}>
          {locale === 'fr' ? 'Enregistrer dans la file hors-ligne' : 'Save to Offline Outbox'}
        </Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, gap: 12 },
  title: { fontSize: 20, fontWeight: '700', color: '#141b24', marginBottom: 4 },
  fieldBlock: { backgroundColor: '#ffffff', padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#dcd8ce' },
  label: { fontSize: 15, fontWeight: '600', color: '#141b24', marginBottom: 8 },
  input: { borderWidth: 1, borderColor: '#767676', borderRadius: 8, padding: 12, fontSize: 16 },
  choiceBtn: { padding: 12, borderRadius: 8, borderWidth: 1, borderColor: '#dcd8ce', marginBottom: 6 },
  choiceBtnActive: { backgroundColor: '#e8f3ee', borderColor: '#0f5c43' },
  choiceText: { fontSize: 15, color: '#141b24' },
  choiceTextActive: { color: '#0f5c43', fontWeight: '700' },
  secondaryBtn: { padding: 12, borderRadius: 8, backgroundColor: '#eeece6', alignItems: 'center' },
  secondaryBtnText: { fontWeight: '600', color: '#141b24' },
  submitBtn: { padding: 16, borderRadius: 10, backgroundColor: '#0f5c43', alignItems: 'center', marginTop: 8 },
  submitBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 16 },
  errorText: { color: '#991b1b', fontWeight: '600', marginTop: 6 },
});
