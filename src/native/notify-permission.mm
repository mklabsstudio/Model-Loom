// macOS notification permission of the running app (Settings → Notifications): Electron has no API for it.
// A Node-API addon loaded in Model Loom's main process, so UNUserNotificationCenter asks about Model Loom itself.
//   status()  → Promise<'authorized' | 'provisional' | 'denied' | 'notDetermined'>
//   request() → Promise<same>: the system's "Allow notifications?" prompt when not asked yet, then the status.
// The completion handlers run on a system queue; a thread-safe function brings the answer back to JavaScript.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <node_api.h>

static const char *StatusName(UNAuthorizationStatus status) {
  switch (status) {
    case UNAuthorizationStatusAuthorized: return "authorized";
    case UNAuthorizationStatusProvisional: return "provisional";
    case UNAuthorizationStatusDenied: return "denied";
    default: return "notDetermined";
  }
}

struct Call {
  napi_deferred deferred;
  napi_threadsafe_function done;
};

// On the JavaScript thread: resolve the promise with the status name, then release the call.
static void Finish(napi_env env, napi_value, void *context, void *data) {
  Call *call = static_cast<Call *>(context);
  const char *name = static_cast<const char *>(data);
  if (env) {
    napi_value value;
    napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &value);
    napi_resolve_deferred(env, call->deferred, value);
  }
  napi_release_threadsafe_function(call->done, napi_tsfn_release);
  delete call;
}

static Call *Begin(napi_env env, napi_value *promise) {
  Call *call = new Call();
  napi_create_promise(env, &call->deferred, promise);
  napi_value name;
  napi_create_string_utf8(env, "notify-permission", NAPI_AUTO_LENGTH, &name);
  napi_create_threadsafe_function(env, nullptr, nullptr, name, 0, 1, nullptr, nullptr, call, Finish, &call->done);
  return call;
}

static void Report(Call *call) {
  [[UNUserNotificationCenter currentNotificationCenter] getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
    napi_call_threadsafe_function(call->done, (void *)StatusName(settings.authorizationStatus), napi_tsfn_blocking);
  }];
}

static napi_value Status(napi_env env, napi_callback_info) {
  napi_value promise;
  Report(Begin(env, &promise));
  return promise;
}

static napi_value Request(napi_env env, napi_callback_info) {
  napi_value promise;
  Call *call = Begin(env, &promise);
  UNAuthorizationOptions options = UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge;
  [[UNUserNotificationCenter currentNotificationCenter] requestAuthorizationWithOptions:options completionHandler:^(BOOL, NSError *) {
    Report(call);
  }];
  return promise;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor props[] = {
    { "status", nullptr, Status, nullptr, nullptr, nullptr, napi_default, nullptr },
    { "request", nullptr, Request, nullptr, nullptr, nullptr, napi_default, nullptr },
  };
  napi_define_properties(env, exports, 2, props);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
