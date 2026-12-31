#import <Quartz/Quartz.h>
#include <node_api.h>

static napi_value visiblePreview(napi_env env, napi_callback_info info) {
    // Asking for sharedPreviewPanel can create it. Only observe existing windows.
    NSString *path = nil;
    for (NSWindow *window in NSApp.windows) {
        if (window.isVisible && [window isKindOfClass:QLPreviewPanel.class]) {
            QLPreviewPanel *panel = (QLPreviewPanel *)window;
            path = panel.currentPreviewItem.previewItemURL.path;
            break;
        }
    }

    napi_value result;
    napi_status status = path
        ? napi_create_string_utf8(env, path.UTF8String, NAPI_AUTO_LENGTH, &result)
        : napi_get_null(env, &result);
    if (status != napi_ok) {
        napi_throw_error(env, NULL, "Could not read the Quick Look item.");
        return NULL;
    }
    return result;
}

NAPI_MODULE_INIT() {
    napi_value read;
    if (napi_create_function(env, "visiblePreview", NAPI_AUTO_LENGTH, visiblePreview,
                             NULL, &read) != napi_ok) {
        napi_throw_error(env, NULL, "Could not create the Quick Look probe.");
        return NULL;
    }
    return read;
}
