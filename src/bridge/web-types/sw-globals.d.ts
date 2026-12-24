// lib.webworker types a dedicated worker's global scope; sw.js runs as a service worker. Only
// tsconfig.sw.json includes this file.
export {};
declare global {
  interface WorkerGlobalScope {
    readonly clients: Clients;
    readonly registration: ServiceWorkerRegistration;
    skipWaiting(): Promise<void>;
  }
  interface WorkerGlobalScopeEventMap {
    install: ExtendableEvent;
    activate: ExtendableEvent;
    fetch: FetchEvent;
    message: ExtendableMessageEvent;
    push: PushEvent;
    notificationclick: NotificationEvent;
  }
  interface PushMessageData {
    json(): unknown;
  }
}
