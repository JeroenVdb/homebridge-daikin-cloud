/**
 * The Onecta API intermittently answers GET /v1/gateway-devices with HTTP 200 and a partially
 * assembled document: management points missing from the array, and datapoints missing from the
 * points that did arrive. The body is self consistent, so nothing downstream can tell it apart
 * from a device that genuinely has less to report.
 *
 * These helpers decide whether a description is complete enough to act on, by comparing it
 * against a high water mark of what the same device has reported before. There is no absolute
 * contract to check against: the Onecta specification has no required properties anywhere, and
 * device classes differ widely, so an air purifier with no operationMode is as valid as an
 * Altherma with one. Only the device's own history says what it should be sending.
 *
 * Deliberately free of Homebridge and daikin-controller-cloud imports so it can be reasoned
 * about, and tested, on its own.
 */

type UnknownRecord = Record<string, unknown>;

export type ManagementPointSummary = {
    embeddedId: string;
    managementPointType: string;
    datapoints: string[];
};

/**
 * embeddedId to the tracked datapoints seen on it. A plain object rather than a Map so it
 * survives a round trip through the Homebridge accessory cache unchanged.
 */
export type CompletenessMark = Record<string, string[]>;

export type CompletenessVerdict =
    | { kind: 'ok' }
    | { kind: 'malformed'; reason: string }
    | { kind: 'offline' }
    | { kind: 'degraded'; missingEmbeddedIds: string[]; missingDatapoints: string[] };

/**
 * The datapoints worth tracking inside a management point, by managementPointType. Only these are
 * recorded in the mark, so only these can be reported missing.
 *
 * This is a filter, not a requirement. A device that never sends operationMode never records it
 * and is never faulted for its absence. What the filter buys is a small, stable mark: tracking
 * every key a device ever sent would fault a response for dropping consumptionData or schedule,
 * which legitimately come and go, and would grow without bound.
 *
 * The list is what this plugin dereferences without a guard, so absence turns into a rejected
 * characteristic read or a throw out of a service constructor. Datapoints that are already
 * guarded at their call sites are left out: serialNumber, controlMode and setpointMode have
 * explicit null branches, and the optional feature switches go through Boolean() probes. Nothing
 * is tracked for indoorUnitHydro, outdoorUnit or userInterface because the plugin reads nothing
 * from them, though their embeddedIds still count towards the management point check, since their
 * disappearance is the clearest sign a document is incomplete.
 *
 * The fields observed dropping in practice (holidayMode, errorCode, isHolidayModeActive,
 * isInErrorState, isInWarningState, isInInstallerState, schedule) are read nowhere in this
 * repository and are correctly absent here.
 */
export const TRACKED_DATAPOINTS: Readonly<Record<string, readonly string[]>> = {
    gateway: ['modelInfo'],
    climateControl: ['name', 'onOffMode', 'operationMode', 'sensoryData', 'temperatureControl'],
    domesticHotWaterTank: ['onOffMode', 'operationMode', 'sensoryData', 'temperatureControl'],
};

const isRecord = (value: unknown): value is UnknownRecord => {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
};

/**
 * Mirrors how DaikinCloudDevice.setDescription decides what counts as a datapoint: anything that
 * is not a truthy object is skipped, which is how embeddedId and managementPointType stay out of
 * the keyed record that getData reads.
 */
const datapointsOf = (managementPoint: UnknownRecord): string[] => {
    return Object.keys(managementPoint).filter(key => {
        const value = managementPoint[key];
        return Boolean(value) && typeof value === 'object';
    }).sort();
};

export const summariseManagementPoints = (desc: unknown): ManagementPointSummary[] => {
    if (!isRecord(desc) || !Array.isArray(desc.managementPoints)) {
        return [];
    }

    const summaries: ManagementPointSummary[] = [];

    for (const managementPoint of desc.managementPoints) {
        if (!isRecord(managementPoint) || typeof managementPoint.embeddedId !== 'string') {
            continue;
        }

        const managementPointType = typeof managementPoint.managementPointType === 'string' ? managementPoint.managementPointType : '';
        const tracked = TRACKED_DATAPOINTS[managementPointType] ?? [];
        const datapoints = datapointsOf(managementPoint);

        summaries.push({
            embeddedId: managementPoint.embeddedId,
            managementPointType,
            datapoints: tracked.filter(datapoint => datapoints.includes(datapoint)),
        });
    }

    return summaries;
};

/**
 * Distinct embeddedIds, sorted. Deduplicated on purpose: setDescription keys its record by
 * embeddedId and the last entry wins, so a description whose array holds the same id twice
 * still yields one management point. Never count the array length.
 */
export const embeddedIdsOf = (desc: unknown): string[] => {
    return [...new Set(summariseManagementPoints(desc).map(summary => summary.embeddedId))].sort();
};

export const markFromDescription = (desc: unknown): CompletenessMark => {
    return raiseMark({}, desc);
};

/** Union of what is already known with what this description carries. Only ever grows. */
export const raiseMark = (mark: CompletenessMark, desc: unknown): CompletenessMark => {
    const raised: CompletenessMark = {};

    for (const [embeddedId, datapoints] of Object.entries(mark)) {
        raised[embeddedId] = [...datapoints];
    }

    for (const summary of summariseManagementPoints(desc)) {
        raised[summary.embeddedId] = [...new Set([...(raised[summary.embeddedId] ?? []), ...summary.datapoints])].sort();
    }

    return raised;
};

/** Whether the mark gained anything, which is the signal that a device has recovered. */
export const markHasGrown = (before: CompletenessMark, after: CompletenessMark): boolean => {
    return Object.keys(after).some(embeddedId => {
        const previous = before[embeddedId];
        return !previous || after[embeddedId].some(datapoint => !previous.includes(datapoint));
    });
};

const isOffline = (desc: UnknownRecord): boolean => {
    const isCloudConnectionUp = desc.isCloudConnectionUp;
    return isRecord(isCloudConnectionUp) && isCloudConnectionUp.value === false;
};

/**
 * @param desc the description as it came back from the API
 * @param mark the high water mark for this device. An empty mark means there is nothing to
 *        compare against, so the description is accepted as the new baseline.
 */
export const assessCompleteness = (desc: unknown, mark: CompletenessMark): CompletenessVerdict => {
    if (!isRecord(desc)) {
        return {kind: 'malformed', reason: 'the device description is not an object'};
    }

    if (!Array.isArray(desc.managementPoints)) {
        return {kind: 'malformed', reason: 'the device description has no managementPoints array'};
    }

    // A gateway that has lost its connection legitimately reports less. Treating that as an
    // incomplete response would retry against a device that is simply not there.
    if (isOffline(desc)) {
        return {kind: 'offline'};
    }

    const summaries = summariseManagementPoints(desc);

    if (summaries.length !== desc.managementPoints.length) {
        return {kind: 'malformed', reason: 'a management point has no embeddedId'};
    }

    const present = new Map(summaries.map(summary => [summary.embeddedId, new Set(summary.datapoints)]));
    const missingEmbeddedIds: string[] = [];
    const missingDatapoints: string[] = [];

    for (const [embeddedId, datapoints] of Object.entries(mark)) {
        const seen = present.get(embeddedId);

        if (!seen) {
            missingEmbeddedIds.push(embeddedId);
            continue;
        }

        for (const datapoint of datapoints) {
            if (!seen.has(datapoint)) {
                missingDatapoints.push(`${embeddedId}/${datapoint}`);
            }
        }
    }

    if (missingEmbeddedIds.length === 0 && missingDatapoints.length === 0) {
        return {kind: 'ok'};
    }

    return {kind: 'degraded', missingEmbeddedIds: missingEmbeddedIds.sort(), missingDatapoints: missingDatapoints.sort()};
};

/**
 * A stable string for one shortfall, so a persistent problem can be logged when it starts and
 * when it changes rather than at every sync.
 */
export const shortfallSignature = (verdict: CompletenessVerdict): string => {
    switch (verdict.kind) {
        case 'degraded':
            return `degraded:${verdict.missingEmbeddedIds.join(',')}:${verdict.missingDatapoints.join(',')}`;
        case 'malformed':
            return `malformed:${verdict.reason}`;
        default:
            return verdict.kind;
    }
};

/** A one line description of a shortfall, for the log. */
export const describeShortfall = (verdict: CompletenessVerdict): string => {
    if (verdict.kind === 'malformed') {
        return verdict.reason;
    }

    if (verdict.kind !== 'degraded') {
        return verdict.kind;
    }

    const parts: string[] = [];

    if (verdict.missingEmbeddedIds.length > 0) {
        parts.push(`missing management points: ${verdict.missingEmbeddedIds.join(', ')}`);
    }

    if (verdict.missingDatapoints.length > 0) {
        parts.push(`missing datapoints: ${verdict.missingDatapoints.join(', ')}`);
    }

    return parts.join('; ');
};
