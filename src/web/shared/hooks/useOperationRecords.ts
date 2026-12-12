import { useEffect, useSyncExternalStore } from 'react';
import { subscribeRecords, getRecordsSnapshot, getRecordsStatus, watchRecords } from '../lib/operation-records';

// The records are server state: while anything shows them they are polled, so progress from another
// browser (or from the server's own runner) appears without a reload
export function useOperationRecords() {
	useEffect(() => watchRecords(), []);
	return useSyncExternalStore(subscribeRecords, getRecordsSnapshot, getRecordsSnapshot);
}

export function useOperationRecordsStatus() {
	return useSyncExternalStore(subscribeRecords, getRecordsStatus, getRecordsStatus);
}
