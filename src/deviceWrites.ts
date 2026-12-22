import {DaikinCloudDevice} from 'daikin-controller-cloud/dist/device';

/**
 * Send a value to the Daikin Cloud and, once it has been accepted, keep it in the local copy of
 * the device too. The library leaves that copy alone, and every HomeKit read is answered from it,
 * so without this the Home app goes back to the old value until the next sync.
 *
 * A rejected write throws before the local copy is touched. The next applied sync replaces the
 * whole copy, so an accepted write that did not take effect corrects itself.
 */
export async function writeDatapoint(
    device: DaikinCloudDevice,
    managementPointId: string,
    dataPoint: string,
    dataPointPath: string | undefined,
    value: string | number,
): Promise<void> {
    if (dataPointPath === undefined) {
        await device.setData(managementPointId, dataPoint, value, undefined);
    } else {
        await device.setData(managementPointId, dataPoint, dataPointPath, value);
    }

    // Looked up after the request, since a sync may have replaced the objects while it was out.
    const written = device.getData(managementPointId, dataPoint, dataPointPath);

    if (written) {
        written.value = value;
    }
}
