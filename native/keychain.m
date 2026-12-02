// Linked into the native launcher. The Keychain service has no standalone read entry point.
#import <Cocoa/Cocoa.h>
#import <Security/Security.h>
#import <unistd.h>
#import <fcntl.h>
#import "keychain-binding.h"

static NSDictionary *prompt(NSString *alias, NSString *preset, NSString *current) {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    NSAlert *alert = [NSAlert new];
    alert.messageText = [NSString stringWithFormat:@"绑定 MailAster 邮箱 · %@", alias];
    alert.informativeText = [NSString stringWithFormat:@"服务商 %@。输入邮箱地址和客户端专用密码或授权码，IMAP 与 SMTP 认证通过后保存到本机钥匙串。", preset];
    NSView *fields = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 380, 66)];
    NSTextField *email = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 38, 380, 24)];
    email.placeholderString = @"邮箱地址";
    email.stringValue = current ?: @"";
    email.editable = !current.length;
    NSSecureTextField *secret = [[NSSecureTextField alloc] initWithFrame:NSMakeRect(0, 4, 380, 24)];
    secret.placeholderString = @"客户端专用密码或授权码";
    [fields addSubview:email];
    [fields addSubview:secret];
    email.nextKeyView = secret;
    alert.accessoryView = fields;
    [alert addButtonWithTitle:@"验证并绑定"];
    [alert addButtonWithTitle:@"取消"];
    [alert.window setInitialFirstResponder:current.length ? secret : email];
    [NSApp activateIgnoringOtherApps:YES];
    if ([alert runModal] != NSAlertFirstButtonReturn || !email.stringValue.length || !secret.stringValue.length) return nil;
    return @{@"username":email.stringValue, @"password":secret.stringValue};
}

extern int confirmMailAsterReview(NSString *review);

static NSDictionary *keychainFailure(OSStatus status) {
    NSString *code;
    switch (status) {
        case errSecInteractionNotAllowed:
        case errSecInteractionRequired: code = @"keychain-interaction-required"; break;
        case errSecDatabaseLocked: code = @"keychain-locked"; break;
        case errSecAuthFailed:
        case errSecMissingEntitlement: code = @"keychain-access-denied"; break;
        case errSecItemNotFound: code = @"keychain-item-missing"; break;
        case errSecNoSuchKeychain:
        case errSecNoDefaultKeychain:
        case errSecNotAvailable: code = @"keychain-unavailable"; break;
        case errSecUserCanceled: code = @"keychain-cancelled"; break;
        case errSecDuplicateItem: code = @"keychain-item-exists"; break;
        default: code = @"keychain-operation-failed"; break;
    }
    return @{@"error":code};
}

static NSDictionary *credentialOperation(NSDictionary *request, OSStatus *lookupStatus) {
    NSDictionary *failed = @{@"error":@"failed"};
    NSString *op = request[@"op"];
    NSString *ref = request[@"ref"];
    NSDictionary *binding = request[@"binding"];
    if (![ref isKindOfClass:NSString.class] || ![[NSUUID alloc] initWithUUIDString:ref] || !validBinding(binding)) return failed;
    if (![@[@"create", @"read", @"delete", @"authorize-upgrade"] containsObject:op]) return failed;
    NSMutableDictionary *query = [@{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService:@"io.github.lc13-jdi.mailaster",
        (__bridge id)kSecUseDataProtectionKeychain:@NO,
        (__bridge id)kSecAttrAccount:ref} mutableCopy];
    if ([op isEqual:@"create"]) {
        if (![request[@"password"] isKindOfClass:NSString.class] || ![request[@"password"] length]) return failed;
        NSDictionary *value = @{@"binding":binding, @"password":request[@"password"]};
        NSData *bytes = [NSJSONSerialization dataWithJSONObject:value options:0 error:NULL];
        if (!bytes) return failed;
        query[(__bridge id)kSecValueData] = bytes;
        query[(__bridge id)kSecAttrLabel] = @"MailAster 邮箱授权";
        query[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
        OSStatus status = SecItemAdd((__bridge CFDictionaryRef)query, NULL);
        return status == errSecSuccess ? @{@"value":@YES} : keychainFailure(status);
    }
    NSMutableDictionary *lookup = [query mutableCopy];
    lookup[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef item = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)lookup, &item);
    if (lookupStatus) *lookupStatus = status;
    if (status == errSecItemNotFound && [op isEqual:@"delete"]) return @{@"value":@YES};
    if (status != errSecSuccess) return keychainFailure(status);
    id data = CFBridgingRelease(item);
    id record = [data isKindOfClass:NSData.class] ? [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL] : nil;
    if (!recordMatchesBinding(record, binding)) return @{@"error":@"keychain-binding-mismatch"};
    if ([op isEqual:@"read"]) return @{@"value":record[@"password"]};
    if ([op isEqual:@"authorize-upgrade"]) return @{@"value":@YES};
    status = SecItemDelete((__bridge CFDictionaryRef)query);
    return status == errSecSuccess || status == errSecItemNotFound ? @{@"value":@YES} : keychainFailure(status);
}

static NSDictionary *quietCredentialOperation(NSDictionary *request, OSStatus *lookupStatus) {
    // Existing bindings use the file-based login keychain; modern per-query
    // authentication options do not suppress its ACL dialogs. This legacy
    // setting is process-wide. The launcher handles requests serially.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    NSDictionary *unavailable = @{@"error":@"keychain-quiet-unavailable"};
    Boolean previous = false;
    if (SecKeychainGetUserInteractionAllowed(&previous) != errSecSuccess) return unavailable;
    @try {
        Boolean allowed = true;
        if (SecKeychainSetUserInteractionAllowed(false) != errSecSuccess ||
            SecKeychainGetUserInteractionAllowed(&allowed) != errSecSuccess || allowed) return unavailable;
        return credentialOperation(request, lookupStatus);
    } @finally {
        // Setting the flag never performs an item lookup. Leave an already
        // noninteractive caller noninteractive after this operation.
        if (previous) SecKeychainSetUserInteractionAllowed(true);
    }
#pragma clang diagnostic pop
}

// The classic file-based keychain shows its own ACL dialog for a data lookup.
// Only this exact native command may reach that lookup with interaction enabled.
static BOOL foregroundTerminal(void) {
    return isatty(STDIN_FILENO) && tcgetpgrp(STDIN_FILENO) == getpgrp();
}

static NSDictionary *upgradeAccess(NSDictionary *request, NSArray<NSString *> *args, BOOL (*foreground)(void)) {
    BOOL quietOnly = args.count == 5 && [args[4] isEqual:@"--check-only"];
    if (![request[@"op"] isEqual:@"authorize-upgrade"] || (args.count != 4 && !quietOnly) || ![args[1] isEqual:@"account"] ||
        ![args[2] isEqual:@"authorize-upgrade"] || ![args[3] isEqual:request[@"alias"]]) {
        return @{@"error":@"keychain-upgrade-command-required"};
    }
    if (!quietOnly && !foreground()) return @{@"error":@"keychain-upgrade-foreground-required"};
    OSStatus lookup = errSecParam;
    NSDictionary *silent = quietCredentialOperation(request, &lookup);
    if ([silent[@"value"] isEqual:@YES]) return @{@"value":@"already-accessible"};
    if (quietOnly || (lookup != errSecAuthFailed && lookup != errSecInteractionNotAllowed &&
                      lookup != errSecInteractionRequired && lookup != errSecDatabaseLocked)) return silent;

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    Boolean permitted = false;
    if (SecKeychainGetUserInteractionAllowed(&permitted) != errSecSuccess || !permitted) {
        return @{@"error":@"keychain-interaction-required"};
    }
#pragma clang diagnostic pop
    // Validate the original bound record inside the native process. Only an
    // outcome crosses back to the worker, including when the owner cancels.
    if (!foreground()) return @{@"error":@"keychain-upgrade-foreground-required"};
    fputs("若要让这份 MailAster 在今后继续使用该绑定，请在 macOS 钥匙串窗口中核对应用，并在系统提供时选择“始终允许”。\n", stderr);
    NSDictionary *answer = credentialOperation(request, NULL);
    return [answer[@"value"] isEqual:@YES] ? @{@"value":@"access-approved"} : answer;
}

NSDictionary *handlePrivateRequest(NSDictionary *request) {
    NSString *op = request[@"op"];
    NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
    if (args.count >= 3 && [args[1] isEqual:@"account"] && [args[2] isEqual:@"authorize-upgrade"] &&
        ![op isEqual:@"authorize-upgrade"]) return @{@"error":@"keychain-upgrade-command-required"};
    if ([op isEqual:@"prompt"]) {
        NSDictionary *record = prompt(request[@"alias"], request[@"preset"], request[@"email"]);
        return record ? @{@"value":record} : @{@"error":@"cancelled"};
    }
    if ([op isEqual:@"confirm"]) {
        int outcome = confirmMailAsterReview(request[@"review"]);
        return outcome == 2 ? @{@"error":@"failed"} : @{@"value":@(outcome == 0)};
    }
    if ([op isEqual:@"authorize-upgrade"]) {
        return upgradeAccess(request, args, foregroundTerminal);
    }
    return quietCredentialOperation(request, NULL);
}
