import {DaikinCloudPlatform} from '../src/platform';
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
