import {PlatformAccessory} from 'homebridge';
import {DaikinCloudAccessoryContext, DaikinCloudPlatform} from '../src/platform';
import {MockPlatformConfig} from './mocks';
import {DaikinCloudController} from 'daikin-controller-cloud';
import {daikinAirConditioningAccessory} from '../src/daikinAirConditioningAccessory';
import {daikinAlthermaAccessory} from '../src/daikinAlthermaAccessory';
import {HomebridgeAPI} from 'homebridge/lib/api.js';
import {Logger} from 'homebridge/lib/logger.js';
import {DaikinCloudDevice} from 'daikin-controller-cloud/dist/device';
import fs from 'node:fs';

jest.mock('daikin-controller-cloud');
jest.mock('homebridge');
jest.mock('../src/daikinAirConditioningAccessory');
jest.mock('../src/daikinAlthermaAccessory');
jest.mock('daikin-controller-cloud/dist/device');

afterEach(() => {
    jest.resetAllMocks();
    jest.useRealTimers();
});

const mockAirconditioningDevice = () => ({
    getId: () => 'MOCK_ID',
    getDescription: () => {
        return {
            deviceModel: 'Airco',
        };
    },
    getData: () => 'MOCK_DATE',
    desc: {
        managementPoints: [
            {
                'embeddedId': 'climateControl',
                'managementPointType': 'climateControl',
            },
        ],
    },
} as unknown as DaikinCloudDevice);

test('Initialize platform', async () => {
    const api = new HomebridgeAPI();
    const platform = new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(), api);

    expect(DaikinCloudController).toHaveBeenCalledWith({
        'oidcAuthorizationTimeoutS': 300,
        'oidcCallbackServerBindAddr': 'SERVER_BIND_ADDRESS',
        'oidcCallbackServerExternalAddress': 'SERVER_EXTERNAL_ADDRESS',
        'oidcCallbackServerPort': 'SERVER_PORT',
        'oidcClientId': 'CLIENT_ID',
        'oidcClientSecret': 'CLIENT_SECRET',
        'oidcTokenSetFilePath': `${api.user.storagePath()}/.daikin-controller-cloud-tokenset`,
    });
    expect(platform.updateIntervalDelay).toBe(900000);
});

test('DaikinCloudPlatform with new Aircondition accessory', (done) => {
    jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices').mockResolvedValue([{
        getId: () => 'MOCK_ID',
        getDescription: () => {
            return {
                deviceModel: 'Airco',
            };
        },
        getData: () => 'MOCK_DATE',
        desc: {
            managementPoints: [
                {
                    'embeddedId': 'climateControl',
                    'managementPointType': 'climateControl',
                },
            ],
        },
    } as unknown as DaikinCloudDevice]);

    const api = new HomebridgeAPI();

    const registerPlatformAccessoriesSpy = jest.spyOn(api, 'registerPlatformAccessories');

    new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(true), api);
    api.signalFinished();

    setTimeout(() => {
        expect(daikinAirConditioningAccessory).toHaveBeenCalled();
        expect(daikinAlthermaAccessory).not.toHaveBeenCalled();
        expect(registerPlatformAccessoriesSpy).toBeCalledWith('homebridge-daikin-cloud', 'DaikinCloud', expect.anything());
        done();
    }, 10);
});

test('DaikinCloudPlatform with new Altherma accessory', (done) => {
    jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices').mockResolvedValue([{
        getId: () => 'MOCK_ID',
        getDescription: () => {
            return {
                deviceModel: 'Altherma',
            };
        },
        getData: () => 'MOCK_DATE',
        desc: {
            managementPoints: [
                {
                    'embeddedId': 'climateControl',
                    'managementPointType': 'climateControl',
                },
            ],
        },
    } as unknown as DaikinCloudDevice]);

    const api = new HomebridgeAPI();

    const registerPlatformAccessoriesSpy = jest.spyOn(api, 'registerPlatformAccessories');

    new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(true), api);
    api.signalFinished();

    setTimeout(() => {
        expect(daikinAlthermaAccessory).toHaveBeenCalled();
        expect(daikinAirConditioningAccessory).not.toHaveBeenCalled();
        expect(registerPlatformAccessoriesSpy).toHaveBeenCalledWith('homebridge-daikin-cloud', 'DaikinCloud', expect.anything());
        done();
    }, 10);
});

describe('Device discovery retry', () => {
    const stopTimers = (platform: DaikinCloudPlatform) => {
        clearInterval(platform.updateInterval);
        clearTimeout(platform.discoveryRetryTimeout);
    };

    test('Retries after a transient failure and creates the accessory', async () => {
        jest.useFakeTimers();
        const getCloudDevices = jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices')
            .mockRejectedValueOnce(new Error('getaddrinfo EAI_AGAIN idp.onecta.daikineurope.com'))
            .mockResolvedValueOnce([mockAirconditioningDevice()]);

        const api = new HomebridgeAPI();
        const registerPlatformAccessoriesSpy = jest.spyOn(api, 'registerPlatformAccessories');

        const platform = new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(true), api);
        api.signalFinished();

        await jest.advanceTimersByTimeAsync(29000);
        expect(getCloudDevices).toHaveBeenCalledTimes(1);
        expect(registerPlatformAccessoriesSpy).not.toHaveBeenCalled();
        expect(platform.updateInterval).toBeUndefined();

        await jest.advanceTimersByTimeAsync(1000);
        expect(getCloudDevices).toHaveBeenCalledTimes(2);
        expect(daikinAirConditioningAccessory).toHaveBeenCalled();
        expect(registerPlatformAccessoriesSpy).toHaveBeenCalledWith('homebridge-daikin-cloud', 'DaikinCloud', expect.anything());
        expect(platform.updateInterval).toBeDefined();

        stopTimers(platform);
    });

    test('Backs off exponentially and caps the delay at the update interval', async () => {
        jest.useFakeTimers();
        const getCloudDevices = jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices')
            .mockRejectedValue(new Error('getaddrinfo EAI_AGAIN idp.onecta.daikineurope.com'));

        const api = new HomebridgeAPI();
        const platform = new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(true), api);
        api.signalFinished();

        // 30s, 1m, 2m, 4m, 8m, then capped at the 15m update interval
        const cumulativeDelays = [30, 90, 210, 450, 930, 1830, 2730].map(seconds => seconds * 1000);
        let elapsed = 0;

        for (let attempt = 0; attempt < cumulativeDelays.length; attempt++) {
            await jest.advanceTimersByTimeAsync(cumulativeDelays[attempt] - elapsed - 1000);
            expect(getCloudDevices).toHaveBeenCalledTimes(attempt + 1);

            await jest.advanceTimersByTimeAsync(1000);
            expect(getCloudDevices).toHaveBeenCalledTimes(attempt + 2);
            elapsed = cumulativeDelays[attempt];
        }

        stopTimers(platform);
    });

    test('Honours the retryAfter of a rate limited error', async () => {
        jest.useFakeTimers();
        const rateLimited = Object.assign(new Error('API request blocked because of rate-limits for 3600 seconds'), {retryAfter: 3600});
        const getCloudDevices = jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices')
            .mockRejectedValue(rateLimited);

        const api = new HomebridgeAPI();
        const platform = new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(true), api);
        api.signalFinished();

        await jest.advanceTimersByTimeAsync(1000 * 3600);
        expect(getCloudDevices).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(1000);
        expect(getCloudDevices).toHaveBeenCalledTimes(2);

        stopTimers(platform);
    });

    test('Does not retry when the tokenset is invalid', async () => {
        jest.useFakeTimers();
        const unlinkSyncSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => undefined);
        const getCloudDevices = jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices')
            .mockRejectedValue(new Error('invalid_grant (Refresh token is invalid or expired)'));

        const api = new HomebridgeAPI();
        const platform = new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(true), api);
        api.signalFinished();

        await jest.advanceTimersByTimeAsync(1000 * 60 * 20);
        expect(getCloudDevices).toHaveBeenCalledTimes(1);
        expect(unlinkSyncSpy).toHaveBeenCalledTimes(1);
        expect(platform.discoveryRetryTimeout).toBeUndefined();
        expect(platform.updateInterval).toBeUndefined();

        stopTimers(platform);
    });

    test('Does not retry when the account has no devices', async () => {
        jest.useFakeTimers();
        const getCloudDevices = jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices').mockResolvedValue([]);

        const api = new HomebridgeAPI();
        const registerPlatformAccessoriesSpy = jest.spyOn(api, 'registerPlatformAccessories');
        const log = new Logger();
        const warnSpy = jest.spyOn(log, 'warn');

        const platform = new DaikinCloudPlatform(log, new MockPlatformConfig(true), api);
        api.signalFinished();

        await jest.advanceTimersByTimeAsync(1000 * 60 * 20);
        expect(getCloudDevices).toHaveBeenCalledTimes(1);
        expect(registerPlatformAccessoriesSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('returned 0 devices'));
        expect(platform.updateInterval).toBeUndefined();

        stopTimers(platform);
    });
});

describe('Discovery completeness', () => {
    const stopTimers = (platform: DaikinCloudPlatform) => {
        clearInterval(platform.updateInterval);
        clearTimeout(platform.discoveryRetryTimeout);
    };

    const mockAlthermaDevice = (embeddedIds: string[]) => ({
        getId: () => 'MOCK_ID',
        getDescription: () => {
            return {
                deviceModel: 'Altherma',
            };
        },
        getData: () => 'MOCK_DATE',
        desc: {
            managementPoints: embeddedIds.map(embeddedId => ({
                'embeddedId': embeddedId,
                'managementPointType': embeddedId === 'climateControlMainZone' ? 'climateControl' : embeddedId,
            })),
        },
    } as unknown as DaikinCloudDevice);

    const HEALTHY = ['gateway', 'climateControlMainZone', 'domesticHotWaterTank', 'indoorUnitHydro', 'outdoorUnit', 'userInterface'];
    const WITHOUT_TANK = HEALTHY.filter(embeddedId => embeddedId !== 'domesticHotWaterTank');

    // A device whose accessory is already in the Homebridge cache, carrying the mark of what it
    // reported last time. Without this there is nothing to compare a first response against.
    const cachedAccessory = (api: HomebridgeAPI) => {
        const accessory = new api.platformAccessory('Altherma', api.hap.uuid.generate('MOCK_ID'));
        accessory.context['device'] = mockAlthermaDevice(HEALTHY);
        accessory.context['knownManagementPoints'] = Object.fromEntries(HEALTHY.map(embeddedId => [embeddedId, []]));
        return accessory as unknown as PlatformAccessory<DaikinCloudAccessoryContext>;
    };

    test('Retries when a management point the device used to report is missing', async () => {
        jest.useFakeTimers();
        const getCloudDevices = jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices')
            .mockResolvedValueOnce([mockAlthermaDevice(WITHOUT_TANK)])
            .mockResolvedValueOnce([mockAlthermaDevice(HEALTHY)]);

        const api = new HomebridgeAPI();
        const platform = new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(true), api);
        platform.configureAccessory(cachedAccessory(api));
        api.signalFinished();

        await jest.advanceTimersByTimeAsync(29000);
        expect(getCloudDevices).toHaveBeenCalledTimes(1);
        expect(daikinAlthermaAccessory).not.toHaveBeenCalled();
        expect(platform.updateInterval).toBeUndefined();

        await jest.advanceTimersByTimeAsync(1000);
        expect(getCloudDevices).toHaveBeenCalledTimes(2);
        expect(daikinAlthermaAccessory).toHaveBeenCalled();
        expect(platform.updateInterval).toBeDefined();

        stopTimers(platform);
    });

    test('Accepts an incomplete response rather than never starting', async () => {
        // The mark comes from the accessory cache and can be out of date, so a device that really
        // did lose a management point must not be able to keep the plugin from booting.
        jest.useFakeTimers();
        jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices')
            .mockResolvedValue([mockAlthermaDevice(WITHOUT_TANK)]);

        const api = new HomebridgeAPI();
        const log = new Logger();
        const warnSpy = jest.spyOn(log, 'warn').mockImplementation();
        const platform = new DaikinCloudPlatform(log, new MockPlatformConfig(true), api);
        const accessory = cachedAccessory(api);
        platform.configureAccessory(accessory);
        api.signalFinished();

        // 30s then 1m, so the third attempt lands at 90 seconds.
        await jest.advanceTimersByTimeAsync(91000);

        expect(daikinAlthermaAccessory).toHaveBeenCalled();
        expect(platform.updateInterval).toBeDefined();
        expect(warnSpy.mock.calls.map(call => String(call[0]))).toContainEqual(expect.stringContaining('taking it as the shape the device now has'));

        stopTimers(platform);
    });

    test('Does not judge a device that is not in the accessory cache', async () => {
        // A first install has no mark, so there is nothing to compare against and no reason to
        // spend retries.
        jest.useFakeTimers();
        const getCloudDevices = jest.spyOn(DaikinCloudController.prototype, 'getCloudDevices')
            .mockResolvedValue([mockAlthermaDevice(WITHOUT_TANK)]);

        const api = new HomebridgeAPI();
        const platform = new DaikinCloudPlatform(new Logger(), new MockPlatformConfig(true), api);
        api.signalFinished();

        await jest.advanceTimersByTimeAsync(1000);
        expect(getCloudDevices).toHaveBeenCalledTimes(1);
        expect(daikinAlthermaAccessory).toHaveBeenCalled();

        stopTimers(platform);
    });
});
