import {API, Characteristic, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service} from 'homebridge';

import {PLATFORM_NAME, PLUGIN_NAME} from './settings';
import {daikinAirConditioningAccessory} from './daikinAirConditioningAccessory';

import {DaikinCloudController} from 'daikin-controller-cloud';

import {daikinAlthermaAccessory} from './daikinAlthermaAccessory';
import {resolve} from 'node:path';
import {DaikinCloudDevice} from 'daikin-controller-cloud/dist/device';
import {StringUtils} from './utils/strings';
import {OnectaClientConfig} from 'daikin-controller-cloud/dist/onecta/oidc-utils';

import fs from 'node:fs';
import {DaikinCloudRepo} from './repository/daikinCloudRepo';
import {
    assessCompleteness,
    CompletenessMark,
    describeShortfall,
    markFromDescription,
    markHasGrown,
    raiseMark,
    shortfallSignature,
} from './deviceCompleteness';

const ONE_SECOND = 1000;
const ONE_MINUTE = ONE_SECOND * 60;
const DISCOVERY_RETRY_BASE_DELAY = ONE_SECOND * 30;

/**
 * How many times to ask again for a complete response before accepting an incomplete one. The
 * mark a discovery response is judged against always comes from the accessory cache, so it can be
 * stale: a device that genuinely lost a management point would otherwise never start. Three
 * attempts is about eight minutes and three extra calls against a daily budget of two hundred.
 */
const INCOMPLETE_DISCOVERY_ATTEMPTS_BEFORE_ACCEPTING = 3;

/**
 * How many syncs in a row have to report the same thing missing before it is taken as the shape
 * the device now has rather than another incomplete response. At the default interval that is
 * forty five minutes. The API fault this guards against comes and goes between syncs and has
 * never been seen three times in a row; a device that has genuinely lost a management point
 * reports the same thing missing every time.
 */
const INCOMPLETE_SYNCS_BEFORE_ACCEPTING = 3;

export type DaikinCloudAccessoryContext = {
    device: DaikinCloudDevice;
    /**
     * The high water mark of what this device has been seen to report. Persisted with the
     * accessory by Homebridge, and written only here, never by a sync.
     */
    knownManagementPoints?: CompletenessMark;
};

type DiscoveryOutcome =
    | { kind: 'success'; devices: DaikinCloudDevice[] }
    | { kind: 'retryable'; retryAfterMs?: number }
    | { kind: 'fatal' };

export class DaikinCloudPlatform implements DynamicPlatformPlugin {
    public readonly Service: typeof Service;
    public readonly Characteristic: typeof Characteristic;

    public readonly accessories: PlatformAccessory<DaikinCloudAccessoryContext>[] = [];

    public readonly storagePath: string = '';
    public controller: DaikinCloudController;

    public readonly updateIntervalDelay = ONE_MINUTE * 15;
    public updateInterval: NodeJS.Timeout | undefined;
    public forceUpdateTimeout: NodeJS.Timeout | undefined;
    public discoveryRetryTimeout: NodeJS.Timeout | undefined;

    private readonly managedAccessories = new Map<string, PlatformAccessory<DaikinCloudAccessoryContext>>();
    private readonly shortfallSignatures = new Map<string, string>();
    private readonly shortfallCounts = new Map<string, number>();

    private discoveryRetryCount = 0;
    private incompleteDiscoveryAttempts = 0;
    private devicesInitialised = false;

    constructor(
        public readonly log: Logger,
        public readonly config: PlatformConfig,
        public readonly api: API,
    ) {
        this.log.info('--- Daikin info for debugging reasons (enable Debug Mode for more logs) ---');

        this.log.debug('[Platform] Initializing platform:', this.config.name);

        this.Service = this.api.hap.Service;
        this.Characteristic = this.api.hap.Characteristic;
        this.storagePath = api.user.storagePath();
        this.updateIntervalDelay = ONE_MINUTE * (this.config.updateIntervalInMinutes || 15);
        const daikinCloudControllerConfig: OnectaClientConfig = {
            oidcClientId: this.config.clientId,
            oidcClientSecret: this.config.clientSecret,
            oidcCallbackServerBindAddr: this.config.oidcCallbackServerBindAddr,
            oidcCallbackServerExternalAddress: this.config.callbackServerExternalAddress,
            oidcCallbackServerPort: this.config.callbackServerPort,
            oidcTokenSetFilePath: resolve(this.storagePath, '.daikin-controller-cloud-tokenset'),
            oidcAuthorizationTimeoutS: 60 * 5,
        };

        this.log.debug('[Config] Homebridge config', this.getPrivacyFriendlyConfig(this.config));
        this.log.debug('[Config] DaikinCloudController config', this.getPrivacyFriendlyOnectaClientConfig(daikinCloudControllerConfig));


        fs.stat(daikinCloudControllerConfig.oidcTokenSetFilePath!, (err, stats) => {
            if (err) {
                this.log.debug('[Config] DaikinCloudController config, oidcTokenSetFile does NOT YET exist, expect a message to start the authorisation flow');
            } else {
                this.log.debug(`[Config] DaikinCloudController config, oidcTokenSetFile does exist, last modified: ${stats.mtime}, created: ${stats.birthtime}`);
            }
        });

        this.controller = new DaikinCloudController(daikinCloudControllerConfig);

        this.api.on('didFinishLaunching', async () => {
            this.controller.on('authorization_request', (url) => {
                this.log.warn(`
                    Please navigate to ${url} to start the authorisation flow. If it is the first time you open this url you will need to accept a security warning.
                    
                    Important: Make sure your Daikin app Redirect URI is set to ${url} in the Daikin Developer Portal.
                `);
            });

            this.controller.on('rate_limit_status', (rateLimitStatus) => {
                if (rateLimitStatus.remainingDay && rateLimitStatus.remainingDay <= 20) {
                    this.log.warn(`[Rate Limit] Rate limit almost reached, you only have ${rateLimitStatus.remainingDay} calls left today`);
                }
                this.log.debug(`[Rate Limit] Remaining calls today: ${rateLimitStatus.remainingDay}/${rateLimitStatus.limitDay} -- this minute: ${rateLimitStatus.remainingMinute}/${rateLimitStatus.limitMinute}`);
            });

            const onInvalidGrantError = () => this.onInvalidGrantError(daikinCloudControllerConfig);
            await this.startPlatform(onInvalidGrantError);

            this.log.info('--------------- End Daikin info for debugging reasons --------------------');
        });
    }

    public configureAccessory(accessory: PlatformAccessory<DaikinCloudAccessoryContext>) {
        this.log.info('[Platform] Loading accessory from cache:', accessory.displayName);
        this.log.debug(`[Platform] ${accessory.displayName} was last seen reporting ${Object.keys(accessory.context.knownManagementPoints ?? {}).join(', ') || 'nothing'}`);
        this.accessories.push(accessory);
    }

    private async startPlatform(onInvalidGrantError: () => void): Promise<void> {
        if (this.devicesInitialised) {
            return;
        }

        const outcome = await this.discoverDevices(this.controller, onInvalidGrantError);

        if (outcome.kind === 'fatal') {
            this.log.error('[Platform] Device discovery aborted, re-authorisation is required. Restart Homebridge to start the authorisation flow.');
            return;
        }

        if (outcome.kind === 'retryable') {
            this.scheduleDiscoveryRetry(onInvalidGrantError, outcome.retryAfterMs);
            return;
        }

        if (outcome.devices.length === 0) {
            this.log.warn('[Platform] Daikin Cloud returned 0 devices, nothing to add to HomeKit. Check that your Daikin account has devices linked and restart Homebridge after adding one.');
            return;
        }

        this.devicesInitialised = true;
        clearTimeout(this.discoveryRetryTimeout);
        this.discoveryRetryTimeout = undefined;

        if (this.discoveryRetryCount > 0) {
            this.log.info(`[API Syncing] Device discovery succeeded after ${this.discoveryRetryCount + 1} attempts`);
        }

        await this.createDevices(outcome.devices);
        this.startUpdateDevicesInterval();
    }

    private scheduleDiscoveryRetry(onInvalidGrantError: () => void, retryAfterMs?: number) {
        const backoffDelay = Math.min(DISCOVERY_RETRY_BASE_DELAY * 2 ** this.discoveryRetryCount, this.updateIntervalDelay);
        const delay = Math.max(backoffDelay, retryAfterMs ? retryAfterMs + ONE_SECOND : 0);
        this.discoveryRetryCount++;

        this.log.warn(`[API Syncing] Device discovery failed (attempt ${this.discoveryRetryCount}), retrying in ${Math.round(delay / ONE_SECOND)} seconds. HomeKit keeps serving cached values until discovery succeeds.`);

        clearTimeout(this.discoveryRetryTimeout);
        this.discoveryRetryTimeout = setTimeout(() => {
            this.startPlatform(onInvalidGrantError);
        }, delay);
    }

    private async discoverDevices(controller: DaikinCloudController, onInvalidGrantError: () => void): Promise<DiscoveryOutcome> {
        try {
            return this.assessDiscoveredDevices(await controller.getCloudDevices());
        } catch (error) {
            if (error instanceof Error) {
                const isInvalidGrantError = error.message.includes('invalid_grant');
                error.message = `[API Syncing] Failed to get cloud devices from Daikin Cloud: ${error.message}`;
                this.log.error(error.message);

                if (isInvalidGrantError) {
                    onInvalidGrantError();
                    return {kind: 'fatal'};
                }

                return {kind: 'retryable', retryAfterMs: DaikinCloudPlatform.getRetryAfterMs(error)};
            }

            this.log.error(`[API Syncing] Failed to get cloud devices from Daikin Cloud: ${String(error)}`);
            return {kind: 'retryable'};
        }
    }

    private cachedAccessoryFor(device: DaikinCloudDevice): PlatformAccessory<DaikinCloudAccessoryContext> | undefined {
        const uuid = this.api.hap.uuid.generate(device.getId());
        return this.accessories.find(accessory => accessory.UUID === uuid);
    }

    /**
     * Services are built from the discovery response and only from it, so an incomplete one at
     * startup leaves HomeKit without whatever was missing until a later sync restores it. Ask
     * again first, using the retry that is already there for a failed discovery.
     *
     * The mark here always comes from the accessory cache, since nothing in this run has had a
     * chance to learn one yet, and a cached mark can be out of date: a device really can lose a
     * management point. So this gives up after a few attempts and accepts what it is given, rather
     * than refusing to start.
     */
    private assessDiscoveredDevices(devices: DaikinCloudDevice[]): DiscoveryOutcome {
        const incomplete = devices.filter(device => {
            const accessory = this.cachedAccessoryFor(device);
            const mark = accessory?.context.knownManagementPoints;

            if (!mark) {
                return false;
            }

            const verdict = assessCompleteness(device.desc, mark);

            if (verdict.kind === 'offline') {
                // Nothing to wait for. Build what there is so HomeKit shows the device at all.
                this.log.warn(`[Platform] ${accessory.displayName} reports that it is not connected to the Daikin Cloud`);
                return false;
            }

            if (verdict.kind === 'ok') {
                return false;
            }

            this.log.warn(`[Platform] ${accessory.displayName} returned an incomplete response at startup (${describeShortfall(verdict)})`);
            return true;
        });

        if (incomplete.length === 0) {
            this.incompleteDiscoveryAttempts = 0;
            return {kind: 'success', devices};
        }

        this.incompleteDiscoveryAttempts++;

        if (this.incompleteDiscoveryAttempts < INCOMPLETE_DISCOVERY_ATTEMPTS_BEFORE_ACCEPTING) {
            return {kind: 'retryable'};
        }

        this.log.warn(`[Platform] Still an incomplete response after ${this.incompleteDiscoveryAttempts} attempts, taking it as the shape the device now has. Anything missing will be added back if it reports it again.`);

        // Forget what these devices used to report. Keeping a mark the device no longer meets
        // would make every later sync look incomplete and be rejected forever. If this was the
        // API being unreliable rather than the device changing, the next complete sync raises the
        // mark again and rebuilds whatever was missing.
        for (const device of incomplete) {
            const accessory = this.cachedAccessoryFor(device);

            if (accessory) {
                accessory.context.knownManagementPoints = {};
            }
        }

        return {kind: 'success', devices};
    }

    /**
     * A RateLimitedError from daikin-controller-cloud carries the number of seconds its client is
     * blocked for. Read that field structurally rather than with instanceof, so we do not depend on
     * the error class identity of the dependency.
     */
    private static getRetryAfterMs(error: Error): number | undefined {
        const {retryAfter} = error as Error & { retryAfter?: unknown };

        if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
            return retryAfter * ONE_SECOND;
        }

        return undefined;
    }

    private async createDevices(devices: DaikinCloudDevice[]) {
        devices.forEach(device => {
            try {
                const uuid = this.api.hap.uuid.generate(device.getId());
                const deviceModel: string = device.getDescription().deviceModel;

                const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);

                this.log.debug('Create Device', deviceModel, JSON.stringify(DaikinCloudRepo.maskSensitiveCloudDeviceData(device.desc), null, 4));

                if (this.isExcludedDevice(this.config.excludedDevicesByDeviceId, uuid)) {
                    this.log.info(`[Platform] Device with id ${uuid} is excluded, don't add accessory`);
                    if (existingAccessory) {
                        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existingAccessory]);
                    }
                    return;
                }

                if (existingAccessory) {
                    this.log.info('[Platform] Restoring existing accessory from cache:', existingAccessory.displayName);
                    existingAccessory.context.device = device;
                    existingAccessory.context.knownManagementPoints = raiseMark(existingAccessory.context.knownManagementPoints ?? {}, device.desc);
                    this.managedAccessories.set(device.getId(), existingAccessory);
                    this.api.updatePlatformAccessories([existingAccessory]);

                    this.buildAccessory(existingAccessory, deviceModel);
                } else {
                    const climateControlEmbeddedId = device.desc.managementPoints.find(mp => mp.managementPointType === 'climateControl')?.embeddedId;
                    const name: string = device.getData(climateControlEmbeddedId, 'name', undefined).value;
                    this.log.info('[Platform] Adding new accessory, deviceModel:', StringUtils.isEmpty(name) ? deviceModel : name);
                    const accessory = new this.api.platformAccessory<DaikinCloudAccessoryContext>(StringUtils.isEmpty(name) ? deviceModel : name, uuid);
                    accessory.context.device = device;
                    accessory.context.knownManagementPoints = raiseMark({}, device.desc);
                    this.managedAccessories.set(device.getId(), accessory);

                    this.buildAccessory(accessory, deviceModel);
                    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
                }
            } catch (error) {
                // eslint-disable-next-line no-console
                console.error(error);

                if (error instanceof Error) {
                    this.log.error(`[Platform] Failed to create HeaterCooler accessory from device, only HeaterCooler is supported at the moment: ${error.message}, device JSON: ${JSON.stringify(device)}`);
                }
            }
        });
    }

    /**
     * Build the HomeKit services for a device. Safe to call again on an accessory that already has
     * some of them: every service class asks getService() before addService(), and the base
     * accessory clears its 'updated' listener before subscribing.
     */
    private buildAccessory(accessory: PlatformAccessory<DaikinCloudAccessoryContext>, deviceModel: string) {
        if (deviceModel === 'Altherma') {
            new daikinAlthermaAccessory(this, accessory);
        } else {
            new daikinAirConditioningAccessory(this, accessory);
        }
    }

    /**
     * Fetch the raw documents and decide, per device, whether to apply them. This deliberately
     * does not use the controller's updateAllDeviceData(), which writes every response straight
     * into the device objects the accessories are reading from. Both make the same single API
     * call, but going through the raw details means an incomplete response is never applied even
     * momentarily.
     */
    private async updateDevices() {
        try {
            const details = await this.controller.getCloudDeviceDetails();

            if (!Array.isArray(details)) {
                throw new Error('the Daikin Cloud returned something that is not a list of devices');
            }

            details.forEach(detail => this.applyDeviceDetail(detail));
        } catch (error) {
            this.log.error(`[API Syncing] Failed to update devices data: ${error instanceof Error ? error.message : JSON.stringify(error)}`);
        }
    }

    private applyDeviceDetail(detail: unknown) {
        const deviceId = (detail as { id?: unknown } | null)?.id;

        if (typeof deviceId !== 'string') {
            this.log.warn('[API Syncing] Ignoring a device in the sync response that has no id');
            return;
        }

        const accessory = this.managedAccessories.get(deviceId);

        if (!accessory) {
            // A device added to the account after startup. Accessories are only created during
            // discovery, so it will appear after the next Homebridge restart.
            this.log.debug(`[API Syncing] Ignoring ${deviceId}, which has no accessory`);
            return;
        }

        const verdict = assessCompleteness(detail, accessory.context.knownManagementPoints ?? {});
        const signature = shortfallSignature(verdict);
        const previousSignature = this.shortfallSignatures.get(deviceId);

        // Log a shortfall when it starts and whenever it changes, not at every sync: a persistent
        // one would otherwise produce a warning every fifteen minutes.
        const reportOnce = (message: string) => {
            if (signature !== previousSignature) {
                this.log.warn(`[API Syncing] ${accessory.displayName} ${message}`);
            }
        };

        this.shortfallSignatures.set(deviceId, signature);

        if (verdict.kind === 'malformed') {
            // Never applied and never accepted: setDescription() would throw on it.
            reportOnce(`returned a response that cannot be read, keeping the previous one (${describeShortfall(verdict)})`);
            this.shortfallCounts.delete(deviceId);
            return;
        }

        if (verdict.kind === 'offline') {
            // It will report fully again when it reconnects, so this must not count towards
            // accepting a smaller shape.
            reportOnce('reports that it is not connected to the Daikin Cloud, keeping the previous response');
            this.shortfallCounts.delete(deviceId);
            return;
        }

        let acceptedAsTheNewShape = false;

        if (verdict.kind === 'degraded') {
            const repeats = signature === previousSignature ? (this.shortfallCounts.get(deviceId) ?? 0) + 1 : 1;
            this.shortfallCounts.set(deviceId, repeats);
            reportOnce(`returned an incomplete response, keeping the previous one (${describeShortfall(verdict)})`);

            if (repeats < INCOMPLETE_SYNCS_BEFORE_ACCEPTING) {
                return;
            }

            // The same thing has been missing every time for long enough that the device has
            // probably changed rather than the API being unreliable. Holding out for a shape it
            // is never going to send again would mean rejecting every sync from now on.
            this.log.warn(`[API Syncing] ${accessory.displayName} has reported the same thing missing for ${repeats} syncs, taking it as the shape the device now has (${describeShortfall(verdict)})`);
            acceptedAsTheNewShape = true;
        }

        this.shortfallSignatures.delete(deviceId);
        this.shortfallCounts.delete(deviceId);

        if (previousSignature && !acceptedAsTheNewShape) {
            this.log.info(`[API Syncing] ${accessory.displayName} is reporting completely again`);
        }

        accessory.context.device.setDescription(detail);

        if (acceptedAsTheNewShape) {
            // Relearn from this response rather than raising the old mark, which is the whole
            // point of accepting it, and skip the rebuild: nothing was gained.
            accessory.context.knownManagementPoints = markFromDescription(detail);
            this.api.updatePlatformAccessories([accessory]);
            return;
        }

        const known = accessory.context.knownManagementPoints ?? {};
        const raised = raiseMark(known, detail);

        if (!markHasGrown(known, raised)) {
            return;
        }

        accessory.context.knownManagementPoints = raised;
        this.rebuildAccessory(accessory);
        this.api.updatePlatformAccessories([accessory]);
    }

    /**
     * A device is reporting something it was not reporting when its services were built. That is
     * either recovery from an incomplete response at startup, in which case a service such as the
     * hot water tank is missing from HomeKit right now, or a device that genuinely gained a
     * management point. Either way the answer is to build what is missing.
     *
     * Services are only ever added here, never removed. Adding is always strictly recovering, so
     * it can happen on the first sync that shows the point. Removing one would need to be sure the
     * absence is permanent rather than another incomplete response, and a stale extra tile is a
     * far smaller problem than a missing one.
     */
    private rebuildAccessory(accessory: PlatformAccessory<DaikinCloudAccessoryContext>) {
        this.log.warn(`[Platform] ${accessory.displayName} is reporting management points that were missing when its services were built, adding what is missing`);

        try {
            this.buildAccessory(accessory, accessory.context.device.getDescription().deviceModel);
        } catch (error) {
            // Never let this take out the sync interval; the next sync will try again.
            this.log.error(`[Platform] Failed to rebuild ${accessory.displayName}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    forceUpdateDevices(delay: number = this.config.forceUpdateDelay || ONE_SECOND * 60) {
        this.log.debug(`[API Syncing] Force update devices data (delayed by ${delay}, update pending: ${this.forceUpdateTimeout || 'no update pending'})`);

        clearInterval(this.updateInterval);
        clearTimeout(this.forceUpdateTimeout);

        this.forceUpdateTimeout = setTimeout(async () => {
            await this.updateDevices();
            this.startUpdateDevicesInterval();
        }, delay);
    }

    private startUpdateDevicesInterval() {
        clearInterval(this.updateInterval);
        this.log.debug(`[API Syncing] (Re)starting update devices interval every ${this.updateIntervalDelay / ONE_MINUTE} minutes`);
        this.updateInterval = setInterval(async () => {
            await this.updateDevices();
        }, this.updateIntervalDelay);
    }

    private isExcludedDevice(excludedDevicesByDeviceId: Array<string>, deviceId: string): boolean {
        return typeof excludedDevicesByDeviceId !== 'undefined' && excludedDevicesByDeviceId.includes(deviceId);
    }

    private getPrivacyFriendlyConfig(config: PlatformConfig): object {
        return {
            ...config,
            clientId: StringUtils.mask(config.clientId),
            clientSecret: StringUtils.mask(config.clientSecret),
            excludedDevicesByDeviceId: config.excludedDevicesByDeviceId ? config.excludedDevicesByDeviceId.map(deviceId => StringUtils.mask(deviceId)) : [],
        };
    }

    private getPrivacyFriendlyOnectaClientConfig(config: OnectaClientConfig): object {
        return {
            ...config,
            oidcClientId: StringUtils.mask(config.oidcClientId),
            oidcClientSecret: StringUtils.mask(config.oidcClientSecret),
        };
    }

    private onInvalidGrantError(daikinCloudControllerConfig: OnectaClientConfig) {
        this.log.warn('[API Syncing] TokenSet is invalid, removing TokenSet file');
        try {
            fs.unlinkSync(daikinCloudControllerConfig.oidcTokenSetFilePath!);
            this.log.warn('[API Syncing] TokenSet file is removed, restart Homebridge to restart the authorisation flow');
        } catch (e) {
            this.log.error('[API Syncing] TokenSet file could not be removed, remove it manually. Location: ', daikinCloudControllerConfig.oidcTokenSetFilePath, e);
        }
    }
}
