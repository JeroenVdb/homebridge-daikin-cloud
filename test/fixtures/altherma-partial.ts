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
