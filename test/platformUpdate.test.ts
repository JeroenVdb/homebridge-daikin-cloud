import {PlatformAccessory} from 'homebridge';
import {DaikinCloudAccessoryContext, DaikinCloudPlatform} from '../src/platform';
import {MockPlatformConfig} from './mocks';
import {DaikinCloudController} from 'daikin-controller-cloud';
import {DaikinCloudDevice} from 'daikin-controller-cloud/dist/device';
import {OnectaClient} from 'daikin-controller-cloud/dist/onecta/oidc-client';
import {HomebridgeAPI} from 'homebridge/lib/api.js';
import {Logger} from 'homebridge/lib/logger.js';
import {
    althermaHollowTank,
    althermaOffline,
    althermaShortN3,
    althermaWithoutHolidayMode,
    althermaWithoutManagementPointsArray,
    althermaWithoutTank,
    healthyAltherma,
} from './fixtures/altherma-partial';

const TANK = 'domesticHotWaterTank';

type Harness = {
    platform: DaikinCloudPlatform;
    device: DaikinCloudDevice;
    log: Logger;
    warnings: () => string[];
    accessory: () => PlatformAccessory<DaikinCloudAccessoryContext>;
    poll: (detail: unknown) => Promise<void>;
};

const bootPlatform = async (discoveryResponse: unknown = healthyAltherma()): Promise<Harness> => {
    const device = new DaikinCloudDevice(discoveryResponse, undefined as unknown as OnectaClient);

    jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices').mockResolvedValue([device]);

    const api = new HomebridgeAPI();
    const log = new Logger();
    const warnSpy = jest.spyOn(log, 'warn').mockImplementation();
    jest.spyOn(log, 'error').mockImplementation();
    jest.spyOn(log, 'info').mockImplementation();

    const registered: PlatformAccessory<DaikinCloudAccessoryContext>[] = [];
    jest.spyOn(api, 'registerPlatformAccessories').mockImplementation((_plugin, _platform, accessories) => {
        registered.push(...accessories as unknown as PlatformAccessory<DaikinCloudAccessoryContext>[]);
    });
    jest.spyOn(api, 'updatePlatformAccessories').mockImplementation();

    const platform = new DaikinCloudPlatform(log, new MockPlatformConfig(true), api);
    api.signalFinished();
    await jest.advanceTimersByTimeAsync(1);

    return {
        platform,
        device,
        log,
        warnings: () => warnSpy.mock.calls.map(call => String(call[0])),
        accessory: () => registered[0],
        poll: async (detail: unknown) => {
            jest.spyOn(DaikinCloudController.prototype, 'getCloudDeviceDetails').mockResolvedValue(detail as never);
            platform.forceUpdateDevices(0);
            await jest.advanceTimersByTimeAsync(1);
        },
    };
};

const stopTimers = (platform: DaikinCloudPlatform) => {
    clearInterval(platform.updateInterval);
    clearTimeout(platform.forceUpdateTimeout);
    clearTimeout(platform.discoveryRetryTimeout);
};

beforeEach(() => {
    jest.useFakeTimers();
});

afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

describe('Syncing an incomplete response', () => {
    it.each([
        ['the tank is gone', althermaWithoutTank],
        ['three management points are gone', althermaShortN3],
        ['the tank is present but hollow', althermaHollowTank],
    ])('keeps the previous description when %s', async (_label, fixture) => {
        const harness = await bootPlatform();
        const setDescription = jest.spyOn(DaikinCloudDevice.prototype, 'setDescription');

        await harness.poll([fixture()]);

        expect(setDescription).not.toHaveBeenCalled();

        // The point of the guard: every read a HomeKit handler makes still answers, with the
        // previous value, instead of dereferencing null.
        expect(harness.device.getData(TANK, 'onOffMode', undefined).value).toBe('on');
        expect(harness.device.getData(TANK, 'operationMode', undefined)).not.toBeNull();
        expect(harness.device.getData(TANK, 'sensoryData', '/tankTemperature').value).toBe(48);
        expect(harness.device.getData('outdoorUnit', 'softwareVersion', undefined).value).toBe('FFFF');

        stopTimers(harness.platform);
    });

    it('applies a response that only dropped a datapoint nobody reads', async () => {
        const harness = await bootPlatform();
        const changed = althermaWithoutHolidayMode();
        const tank = changed.managementPoints.find(mp => mp.embeddedId === TANK) as Record<string, unknown>;
        tank.sensoryData = {value: {tankTemperature: {value: 51}}};

        await harness.poll([changed]);

        expect(harness.device.getData(TANK, 'sensoryData', '/tankTemperature').value).toBe(51);
        expect(harness.warnings().filter(warning => warning.includes('incomplete'))).toHaveLength(0);

        stopTimers(harness.platform);
    });

    it('warns once while the same shortfall persists, and says so when it clears', async () => {
        const harness = await bootPlatform();

        await harness.poll([althermaWithoutTank()]);
        await harness.poll([althermaWithoutTank()]);

        expect(harness.warnings().filter(warning => warning.includes('incomplete'))).toHaveLength(1);

        const info = jest.spyOn(harness.log, 'info');
        await harness.poll([healthyAltherma()]);

        expect(info.mock.calls.map(call => String(call[0]))).toContainEqual(expect.stringContaining('reporting completely again'));

        stopTimers(harness.platform);
    });

    it('reports an offline device as offline rather than incomplete', async () => {
        const harness = await bootPlatform();
        const setDescription = jest.spyOn(DaikinCloudDevice.prototype, 'setDescription');

        await harness.poll([althermaOffline()]);

        expect(setDescription).not.toHaveBeenCalled();
        expect(harness.warnings().filter(warning => warning.includes('not connected to the Daikin Cloud'))).toHaveLength(1);

        stopTimers(harness.platform);
    });

    it('survives a response that is not a list of devices', async () => {
        const harness = await bootPlatform();
        const error = jest.spyOn(harness.log, 'error');

        await harness.poll({message: 'nope'});

        expect(error.mock.calls.map(call => String(call[0]))).toContainEqual(expect.stringContaining('not a list of devices'));
        expect(harness.platform.updateInterval).toBeDefined();

        stopTimers(harness.platform);
    });

    it('ignores a device it has no accessory for', async () => {
        const harness = await bootPlatform();
        const setDescription = jest.spyOn(DaikinCloudDevice.prototype, 'setDescription');

        await harness.poll([{...healthyAltherma(), id: 'SOME_OTHER_DEVICE'}]);

        expect(setDescription).not.toHaveBeenCalled();

        stopTimers(harness.platform);
    });
});

describe('Recovering from an incomplete startup', () => {
    it('rebuilds the hot water tank service when a sync restores the management point', async () => {
        // The headline bug. If discovery lands on a response with no domesticHotWaterTank, the
        // service is never built, and before this the accessory was only ever constructed once,
        // so it stayed missing for the life of the process while HomeKit kept showing the cached
        // tile serving frozen values.
        const harness = await bootPlatform(althermaWithoutTank());

        expect(harness.accessory().getService('Hot water tank')).toBeUndefined();

        await harness.poll([healthyAltherma()]);

        expect(harness.accessory().getService('Hot water tank')).toBeDefined();

        stopTimers(harness.platform);
    });

    it('does not rebuild when nothing was gained', async () => {
        const harness = await bootPlatform();
        const updatePlatformAccessories = jest.spyOn(harness.platform.api, 'updatePlatformAccessories');

        await harness.poll([healthyAltherma()]);

        expect(updatePlatformAccessories).not.toHaveBeenCalled();

        stopTimers(harness.platform);
    });

    it('does not accumulate updated listeners across rebuilds', async () => {
        const harness = await bootPlatform(althermaWithoutTank());

        for (let recovery = 0; recovery < 3; recovery++) {
            await harness.poll([althermaWithoutTank()]);
            await harness.poll([healthyAltherma()]);
            expect(harness.device.listenerCount('updated')).toBe(1);
        }

        stopTimers(harness.platform);
    });
});

describe('Accepting a device that has genuinely changed', () => {
    it('takes the smaller shape after the same thing is missing three syncs running', async () => {
        // The mark must not be able to reject every sync forever. A zone that is removed, or a
        // unit that is swapped, reports the same thing missing every time, unlike the API fault,
        // which comes and goes between syncs.
        const harness = await bootPlatform();
        const setDescription = jest.spyOn(DaikinCloudDevice.prototype, 'setDescription');

        await harness.poll([althermaWithoutTank()]);
        await harness.poll([althermaWithoutTank()]);
        expect(setDescription).not.toHaveBeenCalled();

        await harness.poll([althermaWithoutTank()]);
        expect(setDescription).toHaveBeenCalled();
        expect(harness.warnings()).toContainEqual(expect.stringContaining('taking it as the shape the device now has'));

        // And having accepted it, the next identical response is no longer a shortfall at all.
        setDescription.mockClear();
        await harness.poll([althermaWithoutTank()]);
        expect(setDescription).toHaveBeenCalled();

        stopTimers(harness.platform);
    });

    it('starts counting again when the shortfall changes', async () => {
        const harness = await bootPlatform();
        const setDescription = jest.spyOn(DaikinCloudDevice.prototype, 'setDescription');

        await harness.poll([althermaWithoutTank()]);
        await harness.poll([althermaWithoutTank()]);
        await harness.poll([althermaShortN3()]);

        // A different set of management points is a different shortfall, so this is the first of
        // its kind, not the third in a row.
        expect(setDescription).not.toHaveBeenCalled();

        stopTimers(harness.platform);
    });

    it('never accepts a response it cannot read', async () => {
        const harness = await bootPlatform();
        const setDescription = jest.spyOn(DaikinCloudDevice.prototype, 'setDescription');

        for (let sync = 0; sync < 4; sync++) {
            await harness.poll([althermaWithoutManagementPointsArray()]);
        }

        expect(setDescription).not.toHaveBeenCalled();
        expect(harness.warnings().filter(warning => warning.includes('cannot be read'))).toHaveLength(1);

        stopTimers(harness.platform);
    });

    it('never accepts a smaller shape from a device that is offline', async () => {
        const harness = await bootPlatform();
        const setDescription = jest.spyOn(DaikinCloudDevice.prototype, 'setDescription');

        for (let sync = 0; sync < 4; sync++) {
            await harness.poll([althermaOffline()]);
        }

        expect(setDescription).not.toHaveBeenCalled();

        stopTimers(harness.platform);
    });
});
