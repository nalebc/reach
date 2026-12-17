// Open per operation. A suspended Home Screen app can lose its connection
// to IndexedDB. Never cache a rejected open or use an uncommitted key.
export function storeTransaction<T>(
  name: string, storeName: string, timeout: number,
  start: (store: IDBObjectStore) => () => T,
  mode: IDBTransactionMode = "readwrite",
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    let retired = false;
    let transaction: IDBTransaction | undefined;
    const fail = () => {
      retired = true;
      clearTimeout(timer);
      reject(Error("Could not access saved keys. Allow browser storage and try again."));
    };
    const timer = setTimeout(() => {
      fail();
      try { transaction?.abort(); } catch { /* Already finished. */ }
    }, timeout);
    request.onerror = request.onblocked = fail;
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(storeName)) request.result.createObjectStore(storeName);
    };
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (retired) return;
        transaction = db.transaction(storeName, mode);
        transaction.onerror = transaction.onabort = fail;
        const result = start(transaction.objectStore(storeName));
        transaction.oncomplete = () => {
          clearTimeout(timer);
          if (retired) return;
          try { resolve(result()); } catch { fail(); }
        };
      } catch {
        fail();
        try { transaction?.abort(); } catch { /* Already finished. */ }
      }
      finally { db.close(); }
    };
  });
}

export const keyTransaction = storeTransaction;
