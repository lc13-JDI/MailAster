// Compile the production request handler with in-memory substitutes for all
// Security calls. Any attempt to create AppKit's application exits the test.
#import <Cocoa/Cocoa.h>
#import <Security/Security.h>
#import <unistd.h>

@interface NoWindow : NSObject
+ (NSApplication *)sharedApplication;
@end
@implementation NoWindow
+ (NSApplication *)sharedApplication { _exit(20); }
@end

static Boolean allowed = true;
static OSStatus setStatus, getStatus, itemStatus;
static BOOL ignoreSetting, failVerification;
static NSUInteger accesses, confirms, interactiveCopies;
static BOOL upgradeFixture, foreground = YES, loseForeground;
static OSStatus interactiveStatus;
static BOOL fixtureForeground(void) { return foreground; }
static NSData *stored;

static OSStatus setInteraction(Boolean value) {
    if (!ignoreSetting && !setStatus) allowed = value;
    return setStatus;
}
static OSStatus getInteraction(Boolean *value) {
    *value = allowed;
    if (failVerification && !allowed) return errSecNotAvailable;
    return getStatus;
}
static void checkQuery(CFDictionaryRef query) {
    if (allowed) _exit(22);
    NSDictionary *properties = (__bridge NSDictionary *)query;
    if (![properties[(__bridge id)kSecUseDataProtectionKeychain] isEqual:@NO]) _exit(23);
    accesses++;
}
static OSStatus addItem(CFDictionaryRef query, CFTypeRef *result) {
    checkQuery(query);
    if (!itemStatus) stored = ((__bridge NSDictionary *)query)[(__bridge id)kSecValueData];
    return itemStatus;
}
static OSStatus copyItem(CFDictionaryRef query, CFTypeRef *result) {
    if (allowed) {
        if (!upgradeFixture || !foreground) _exit(24);
        NSDictionary *properties = (__bridge NSDictionary *)query;
        if (![properties[(__bridge id)kSecUseDataProtectionKeychain] isEqual:@NO] ||
            ![properties[(__bridge id)kSecReturnData] isEqual:@YES] ||
            ![properties[(__bridge id)kSecAttrService] isEqual:@"io.github.lc13-jdi.mailaster"]) _exit(25);
        interactiveCopies++;
        if (!interactiveStatus) *result = CFBridgingRetain(stored);
        return interactiveStatus;
    }
    checkQuery(query);
    if (loseForeground) foreground = NO;
    if (!itemStatus) *result = CFBridgingRetain(stored);
    return itemStatus;
}
static OSStatus deleteItem(CFDictionaryRef query) {
    checkQuery(query);
    if (!itemStatus) stored = nil;
    return itemStatus;
}

#define NSApplication NoWindow
#define SecKeychainSetUserInteractionAllowed setInteraction
#define SecKeychainGetUserInteractionAllowed getInteraction
#define SecItemAdd addItem
#define SecItemCopyMatching copyItem
#define SecItemDelete deleteItem
#import "../../native/keychain.m"

int confirmMailAsterReview(NSString *review) { confirms++; return 0; }

int main(void) { @autoreleasepool {
    NSDictionary *binding = @{ @"accountId":NSUUID.UUID.UUIDString, @"preset":@"qq", @"email":@"fixture@example.com" };
    NSMutableDictionary *request = [@{ @"ref":NSUUID.UUID.UUIDString, @"binding":binding, @"op":@"create", @"password":@"fixture" } mutableCopy];
    if (![handlePrivateRequest(request)[@"value"] isEqual:@YES] || accesses != 1 || !allowed) return 1;
    request[@"op"] = @"read";
    allowed = false;
    if (![handlePrivateRequest(request)[@"value"] isEqual:@"fixture"] || accesses != 2 || allowed) return 2;

    // If disabling interaction fails, or the flag cannot be verified, there
    // must be zero attempts to read a secret, even after a previous success.
    allowed = true;
    setStatus = errSecNotAvailable;
    if (![handlePrivateRequest(request)[@"error"] isEqual:@"keychain-quiet-unavailable"] || accesses != 2) return 3;
    setStatus = errSecSuccess; getStatus = errSecNotAvailable;
    if (![handlePrivateRequest(request)[@"error"] isEqual:@"keychain-quiet-unavailable"] || accesses != 2) return 4;
    getStatus = errSecSuccess; ignoreSetting = YES; allowed = true;
    if (![handlePrivateRequest(request)[@"error"] isEqual:@"keychain-quiet-unavailable"] || accesses != 2) return 5;
    ignoreSetting = NO; failVerification = YES;
    if (![handlePrivateRequest(request)[@"error"] isEqual:@"keychain-quiet-unavailable"] || accesses != 2 || !allowed) return 10;
    failVerification = NO;

    // The send-confirmation dispatch uses only the fixture callback.
    if (![handlePrivateRequest(@{@"op":@"confirm", @"review":@"fixture"})[@"value"] isEqual:@YES] || confirms != 1) return 6;
    NSDictionary *cases = @{
        @(errSecInteractionNotAllowed):@"keychain-interaction-required", @(errSecInteractionRequired):@"keychain-interaction-required",
        @(errSecDatabaseLocked):@"keychain-locked", @(errSecAuthFailed):@"keychain-access-denied",
        @(errSecItemNotFound):@"keychain-item-missing", @(errSecNotAvailable):@"keychain-unavailable",
        @(errSecUserCanceled):@"keychain-cancelled", @(errSecDuplicateItem):@"keychain-item-exists", @(errSecParam):@"keychain-operation-failed",
    };
    for (NSNumber *status in cases) {
        itemStatus = status.intValue;
        if (![handlePrivateRequest(request) isEqual:@{@"error":cases[status]}] || !allowed) return 7;
    }
    request[@"op"] = @"delete"; itemStatus = errSecItemNotFound;
    if (![handlePrivateRequest(request)[@"value"] isEqual:@YES]) return 8;
    itemStatus = errSecSuccess;
    NSMutableDictionary *other = [binding mutableCopy];
    other[@"accountId"] = NSUUID.UUID.UUIDString;
    request[@"binding"] = other;
    if (![handlePrivateRequest(request)[@"error"] isEqual:@"keychain-binding-mismatch"] || !stored) return 11;
    request[@"binding"] = binding;
    request[@"op"] = @"authorize-upgrade";
    request[@"alias"] = @"first";
    NSArray *command = @[@"mailaster",@"account",@"authorize-upgrade",@"first"];
    NSArray *checkOnly = [command arrayByAddingObject:@"--check-only"];
    upgradeFixture = YES;
    NSUInteger before = accesses;
    if (![handlePrivateRequest(request)[@"error"] isEqual:@"keychain-upgrade-command-required"] || accesses != before) return 30;
    for (NSArray *wrong in @[@[@"mailaster"],@[@"mailaster",@"account",@"check",@"first"],
        @[@"mailaster",@"account",@"authorize-upgrade",@"other"],[command arrayByAddingObject:@"unexpected"]]) {
        if (![upgradeAccess(request,wrong,fixtureForeground)[@"error"] isEqual:@"keychain-upgrade-command-required"] || accesses != before) return 31;
    }
    foreground = NO;
    if (![upgradeAccess(request,command,fixtureForeground)[@"error"] isEqual:@"keychain-upgrade-foreground-required"] || accesses != before) return 32;
    itemStatus = errSecAuthFailed;
    if (![upgradeAccess(request,checkOnly,fixtureForeground)[@"error"] isEqual:@"keychain-access-denied"] || interactiveCopies) return 33;
    foreground = YES;
    itemStatus = errSecSuccess;
    if (![upgradeAccess(request,command,fixtureForeground) isEqual:@{@"value":@"already-accessible"}] || interactiveCopies) return 34;
    itemStatus = errSecMissingEntitlement;
    if (![upgradeAccess(request,command,fixtureForeground)[@"error"] isEqual:@"keychain-access-denied"] || interactiveCopies) return 41;
    itemStatus = errSecItemNotFound;
    if (![upgradeAccess(request,command,fixtureForeground)[@"error"] isEqual:@"keychain-item-missing"] || interactiveCopies) return 35;
    itemStatus = errSecAuthFailed;
    loseForeground = YES;
    if (![upgradeAccess(request,command,fixtureForeground)[@"error"] isEqual:@"keychain-upgrade-foreground-required"] || interactiveCopies) return 36;
    loseForeground = NO;
    foreground = YES;
    allowed = false;
    if (![upgradeAccess(request,command,fixtureForeground)[@"error"] isEqual:@"keychain-interaction-required"] || interactiveCopies || allowed) return 37;
    allowed = true;
    interactiveStatus = errSecUserCanceled;
    if (![upgradeAccess(request,command,fixtureForeground)[@"error"] isEqual:@"keychain-cancelled"] || interactiveCopies != 1 || !stored) return 38;
    interactiveStatus = errSecSuccess;
    if (![upgradeAccess(request,command,fixtureForeground) isEqual:@{@"value":@"access-approved"}] || interactiveCopies != 2) return 39;
    request[@"binding"] = other;
    if (![upgradeAccess(request,command,fixtureForeground)[@"error"] isEqual:@"keychain-binding-mismatch"] || interactiveCopies != 3) return 40;
    upgradeFixture = NO;
    request[@"binding"] = binding;
    request[@"op"] = @"delete";
    itemStatus = errSecSuccess;
    if (![handlePrivateRequest(request)[@"value"] isEqual:@YES] || stored) return 9;
    return 0;
} }
