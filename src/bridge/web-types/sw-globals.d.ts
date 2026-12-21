// lib.webworker types a worker's global scope as a dedicated worker's; sw.js runs as a
// service worker, so its scope gets the service-worker members and events it uses. Only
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
