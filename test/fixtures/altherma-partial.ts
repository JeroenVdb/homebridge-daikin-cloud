// Incomplete variants of the Altherma heat pump description, matching the shapes the Onecta API
// has actually been observed returning with HTTP 200. Derived from the healthy fixture rather
// than copied, so the two cannot drift apart.
//
// Every factory returns a fresh deep clone: DaikinCloudDevice keeps a reference to the
// description it is given, and DaikinCloudRepo.maskSensitiveCloudDeviceData mutates its input,
// so a shared object would leak state between tests.
import {althermaHeatPump} from './altherma-heat-pump';

export type ManagementPoint = Record<string, unknown> & { embeddedId: string };
export type DeviceDescription = Record<string, unknown> & { managementPoints: ManagementPoint[] };

export const healthyAltherma = (): DeviceDescription => JSON.parse(JSON.stringify(althermaHeatPump));

export const withoutManagementPoints = (...embeddedIds: string[]): DeviceDescription => {
    const desc = healthyAltherma();
    desc.managementPoints = desc.managementPoints.filter(mp => !embeddedIds.includes(mp.embeddedId));
    return desc;
};

export const withoutDatapoints = (embeddedId: string, ...datapoints: string[]): DeviceDescription => {
    const desc = healthyAltherma();

    for (const mp of desc.managementPoints) {
        if (mp.embeddedId !== embeddedId) {
            continue;
        }

        for (const datapoint of datapoints) {
            delete mp[datapoint];
        }
    }

    return desc;
};

// The management point is present but hollow. This is the case that throws out of the
// HotWaterTankService constructor rather than out of a read handler, so the accessory ends up
// half configured and HomeKit serves cached values for the life of the process.
export const althermaHollowTank = (): DeviceDescription =>
    withoutDatapoints('domesticHotWaterTank', 'temperatureControl', 'operationMode');

// Three of the shapes braeburn actually received on 2026-08-27, by management point count.
export const althermaShortN5 = (): DeviceDescription => withoutManagementPoints('outdoorUnit');
export const althermaShortN4 = (): DeviceDescription => withoutManagementPoints('outdoorUnit', 'userInterface');
export const althermaShortN3 = (): DeviceDescription => withoutManagementPoints('indoorUnitHydro', 'outdoorUnit', 'userInterface');

// The tank gone entirely. This is the response that silently removes the HomeKit service for the
// life of the process when it lands at startup.
export const althermaWithoutTank = (): DeviceDescription => withoutManagementPoints('domesticHotWaterTank');

// All six points present, one unread field gone. Observed twice, and must be accepted: nothing in
// this plugin reads holidayMode.
export const althermaWithoutHolidayMode = (): DeviceDescription =>
    withoutDatapoints('climateControlMainZone', 'holidayMode');

export const althermaOffline = (): DeviceDescription => {
    const desc = healthyAltherma();
    desc.isCloudConnectionUp = {settable: false, value: false};
    return desc;
};

export const althermaWithoutManagementPointsArray = (): DeviceDescription => {
    const desc = healthyAltherma();
    delete (desc as Record<string, unknown>).managementPoints;
    return desc;
};

// docs/mock-altherma-air-to-water-wlan.json carries embeddedId "3" twice. The array has seven
// entries, the device ends up with six management points, because setDescription keys by
// embeddedId and the last one wins.
export const althermaWithDuplicateEmbeddedId = (): DeviceDescription => {
    const path = require.resolve('../../docs/mock-altherma-air-to-water-wlan.json');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const body = JSON.parse(require('fs').readFileSync(path, 'utf8'));
    return Array.isArray(body) ? body[0] : body;
};
