import { describe, expect, it } from 'vitest';
import {
  SAMPLE_WATER_SURVEY_SCHEMA,
  computeSchemaHash,
  evaluateExpr,
  flattenSubmissionForExport,
  sanitizeSpreadsheetCell,
  validateSubmissionPayload,
} from '../index.js';

describe('@compago/schema-engine', () => {
  it('computes deterministic SHA-256 hash independent of object key order', () => {
    const hashA = computeSchemaHash({ b: 2, a: 1, nested: { y: true, x: false } });
    const hashB = computeSchemaHash({ nested: { x: false, y: true }, a: 1, b: 2 });
    expect(hashA).toBe(hashB);
    expect(hashA).toHaveLength(64);
  });

  it('enforces skip logic so irrelevant required fields are not validated', () => {
    const validFunctional = validateSubmissionPayload(SAMPLE_WATER_SURVEY_SCHEMA, {
      region_code: 'LT',
      village_name: 'Bonaberi',
      is_functional: 'yes',
      gps_location: { lat: 4.07, lon: 9.67, accuracy: 8 },
      water_outlets: [{ flow_liters_per_min: 14.5, outlet_condition: 'good' }],
    });
    expect(validFunctional.valid).toBe(true);

    const brokenMissingDays = validateSubmissionPayload(SAMPLE_WATER_SURVEY_SCHEMA, {
      region_code: 'LT',
      village_name: 'Bonaberi',
      is_functional: 'no',
      gps_location: { lat: 4.07, lon: 9.67 },
      water_outlets: [{ flow_liters_per_min: 0, outlet_condition: 'blocked' }],
    });
    expect(brokenMissingDays.valid).toBe(false);
    expect(brokenMissingDays.issues.some((i) => i.fieldId === 'downtime_days')).toBe(true);
  });

  it('rejects overly deep expression ASTs cleanly', () => {
    let deep: Parameters<typeof evaluateExpr>[0] = { kind: 'lit', value: true };
    for (let i = 0; i < 40; i += 1) {
      deep = { kind: 'not', arg: deep };
    }
    expect(() => evaluateExpr(deep, {})).toThrow(/depth/);
  });

  it('neutralizes CSV/Excel formula injection prefixes', () => {
    expect(sanitizeSpreadsheetCell('=CMD("calc")')).toBe("'=CMD(\"calc\")");
    expect(sanitizeSpreadsheetCell('+1234')).toBe("'+1234");
    expect(sanitizeSpreadsheetCell('-sum(A1)')).toBe("'-sum(A1)");
    expect(sanitizeSpreadsheetCell('@malicious')).toBe("'@malicious");
    expect(sanitizeSpreadsheetCell('Safe Village')).toBe('Safe Village');
  });

  it('flattens repeat groups into separate export sheets linked by _submission_id', () => {
    const flat = flattenSubmissionForExport(
      SAMPLE_WATER_SURVEY_SCHEMA,
      'sub-123',
      {
        region_code: 'CE',
        village_name: 'Mbalmayo',
        is_functional: 'yes',
        gps_location: { lat: 3.51, lon: 11.5 },
        water_outlets: [
          { flow_liters_per_min: 10, outlet_condition: 'good' },
          { flow_liters_per_min: 4, outlet_condition: 'leaking' },
        ],
      },
      { locale: 'fr', useLabels: true },
    );
    expect(flat.mainRow.village_name).toBe('Mbalmayo');
    expect(flat.repeatSheets.water_outlets?.rows).toHaveLength(2);
    expect(flat.repeatSheets.water_outlets?.rows[1]?._repeat_index).toBe(1);
    expect(flat.repeatSheets.water_outlets?.rows[1]?._submission_id).toBe('sub-123');
  });
});
