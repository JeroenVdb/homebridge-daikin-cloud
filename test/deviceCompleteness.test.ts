import {
    assessCompleteness,
    CompletenessMark,
    describeShortfall,
    embeddedIdsOf,
    markFromDescription,
    markHasGrown,
    raiseMark,
    shortfallSignature,
    summariseManagementPoints,
} from '../src/deviceCompleteness';
import {althermaHeatPump} from './fixtures/altherma-heat-pump';
import {dx4Airco} from './fixtures/dx4-airco';
import {
    althermaHollowTank,
    althermaOffline,
    althermaShortN3,
    althermaShortN4,
    althermaShortN5,
    althermaWithDuplicateEmbeddedId,
    althermaWithoutHolidayMode,
    althermaWithoutManagementPointsArray,
    althermaWithoutTank,
    healthyAltherma,
} from './fixtures/altherma-partial';

const HEALTHY_IDS = [
    'climateControlMainZone',
    'domesticHotWaterTank',
    'gateway',
    'indoorUnitHydro',
    'outdoorUnit',
    'userInterface',
];

const healthyMark = (): CompletenessMark => markFromDescription(healthyAltherma());

describe('embeddedIdsOf', () => {
    it('returns the distinct ids, sorted', () => {
        expect(embeddedIdsOf(althermaHeatPump)).toEqual(HEALTHY_IDS);
    });

    it('deduplicates a repeated embeddedId', () => {
        // The array has seven entries, but setDescription keys its record by embeddedId and the
        // last entry wins, so the device really has six management points. Anything that counts
        // the array instead of the ids will disagree with the device object.
        const desc = althermaWithDuplicateEmbeddedId();

        expect(desc.managementPoints).toHaveLength(7);
        expect(embeddedIdsOf(desc)).toHaveLength(6);
    });

    it('returns nothing for a description with no managementPoints array', () => {
        expect(embeddedIdsOf(althermaWithoutManagementPointsArray())).toEqual([]);
        expect(embeddedIdsOf(undefined)).toEqual([]);
    });
});

describe('summariseManagementPoints', () => {
    it('records only the tracked datapoints', () => {
        const climateControl = summariseManagementPoints(althermaHeatPump)
            .find(summary => summary.embeddedId === 'climateControlMainZone');

        expect(climateControl?.managementPointType).toBe('climateControl');
        expect(climateControl?.datapoints).toEqual(['name', 'onOffMode', 'operationMode', 'sensoryData', 'temperatureControl']);
    });

    it('records nothing for a management point the plugin does not read', () => {
        const outdoorUnit = summariseManagementPoints(althermaHeatPump)
            .find(summary => summary.embeddedId === 'outdoorUnit');

        expect(outdoorUnit).toBeDefined();
        expect(outdoorUnit?.datapoints).toEqual([]);
    });
});

describe('raiseMark', () => {
    it('only ever grows', () => {
        const full = healthyMark();
        const afterShortResponse = raiseMark(full, althermaWithoutTank());

        expect(afterShortResponse).toEqual(full);
    });

    it('adds a management point that was not previously known', () => {
        const partial = markFromDescription(althermaWithoutTank());

        expect(Object.keys(partial)).not.toContain('domesticHotWaterTank');
        expect(Object.keys(raiseMark(partial, healthyAltherma()))).toContain('domesticHotWaterTank');
    });

    it('reports growth only when something was actually gained', () => {
        const partial = markFromDescription(althermaWithoutTank());
        const full = raiseMark(partial, healthyAltherma());

        expect(markHasGrown(partial, full)).toBe(true);
        expect(markHasGrown(full, raiseMark(full, althermaWithoutTank()))).toBe(false);
    });
});

describe('assessCompleteness', () => {
    it('accepts a healthy description', () => {
        expect(assessCompleteness(healthyAltherma(), healthyMark())).toEqual({kind: 'ok'});
    });

    it('accepts any description when there is no mark to compare against', () => {
        // A first install has no history. Rejecting here would mean never starting.
        expect(assessCompleteness(althermaShortN3(), {})).toEqual({kind: 'ok'});
    });

    it('reports the missing hot water tank', () => {
        expect(assessCompleteness(althermaWithoutTank(), healthyMark())).toEqual({
            kind: 'degraded',
            missingEmbeddedIds: ['domesticHotWaterTank'],
            missingDatapoints: [],
        });
    });

    it('reports a management point dropped from the middle', () => {
        // The n=5 response of 2026-08-27 03:53 kept userInterface and dropped outdoorUnit, so the
        // loss is not a truncated prefix and cannot be detected by counting.
        expect(assessCompleteness(althermaShortN5(), healthyMark())).toEqual({
            kind: 'degraded',
            missingEmbeddedIds: ['outdoorUnit'],
            missingDatapoints: [],
        });
    });

    it.each([
        ['n=4', althermaShortN4, ['outdoorUnit', 'userInterface']],
        ['n=3', althermaShortN3, ['indoorUnitHydro', 'outdoorUnit', 'userInterface']],
    ])('reports every missing management point for a %s response', (_label, fixture, expected) => {
        const verdict = assessCompleteness(fixture(), healthyMark());

        expect(verdict.kind).toBe('degraded');
        expect(verdict.kind === 'degraded' && verdict.missingEmbeddedIds).toEqual(expected);
    });

    it('accepts a response that only dropped a datapoint nobody reads', () => {
        // Two of the five captured short responses were complete at the management point level and
        // only missing holidayMode. Nothing in this plugin reads it, so faulting the response
        // would spend API quota to replace something already usable.
        expect(assessCompleteness(althermaWithoutHolidayMode(), healthyMark())).toEqual({kind: 'ok'});
    });

    it('reports a management point that is present but hollow', () => {
        expect(assessCompleteness(althermaHollowTank(), healthyMark())).toEqual({
            kind: 'degraded',
            missingEmbeddedIds: [],
            missingDatapoints: ['domesticHotWaterTank/operationMode', 'domesticHotWaterTank/temperatureControl'],
        });
    });

    it('reports an offline device rather than an incomplete one', () => {
        // A gateway that has lost its connection legitimately reports less, and retrying against
        // it would never succeed.
        expect(assessCompleteness(althermaOffline(), healthyMark())).toEqual({kind: 'offline'});
    });

    it.each([
        ['no managementPoints array', althermaWithoutManagementPointsArray()],
        ['not an object', 'nope'],
        ['undefined', undefined],
    ])('reports a malformed description: %s', (_label, desc) => {
        expect(assessCompleteness(desc, healthyMark()).kind).toBe('malformed');
    });

    it('does not fault an air conditioner, which has fewer management points by design', () => {
        expect(assessCompleteness(dx4Airco, markFromDescription(dx4Airco))).toEqual({kind: 'ok'});
    });
});

describe('shortfallSignature', () => {
    it('is stable for the same shortfall and differs for another', () => {
        const mark = healthyMark();
        const missingTank = shortfallSignature(assessCompleteness(althermaWithoutTank(), mark));

        expect(shortfallSignature(assessCompleteness(althermaWithoutTank(), mark))).toBe(missingTank);
        expect(shortfallSignature(assessCompleteness(althermaShortN3(), mark))).not.toBe(missingTank);
    });
});

describe('describeShortfall', () => {
    it('names both what is missing and where', () => {
        expect(describeShortfall(assessCompleteness(althermaWithoutTank(), healthyMark())))
            .toBe('missing management points: domesticHotWaterTank');
        expect(describeShortfall(assessCompleteness(althermaHollowTank(), healthyMark())))
            .toBe('missing datapoints: domesticHotWaterTank/operationMode, domesticHotWaterTank/temperatureControl');
    });
});
