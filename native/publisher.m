// Maintainer-only tool. Pin its hardened, signed binary before enrolling a key.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <CommonCrypto/CommonDigest.h>
#import <fcntl.h>
#import <pwd.h>
#import <sys/stat.h>
#import <unistd.h>

#pragma clang diagnostic ignored "-Wdeprecated-declarations"
#define KEY(x) ((__bridge id)(x))
static NSString *const publisherTag = @"io.github.lc13-jdi.mailaster.publisher.p256.v1";

static NSData *digest(NSData *worker) {
    unsigned char bytes[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(worker.bytes, (CC_LONG)worker.length, bytes);
    return [NSData dataWithBytes:bytes length:sizeof(bytes)];
}

static NSData *readWorker(const char *file) {
    int fd = open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) return nil;
    struct stat st;
    NSMutableData *data = nil;
    if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0 && st.st_size <= 128 * 1024 * 1024) {
        data = [NSMutableData dataWithLength:(NSUInteger)st.st_size];
        size_t readBytes = 0;
        while (readBytes < data.length) {
            ssize_t n = read(fd, (char *)data.mutableBytes + readBytes, data.length - readBytes);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) { data = nil; break; }
            readBytes += (size_t)n;
        }
        char extra;
        if (read(fd, &extra, 1) != 0) data = nil;
    }
    close(fd);
    return data;
}

static BOOL foregroundTerminal(void) {
    return isatty(STDIN_FILENO) && isatty(STDERR_FILENO) &&
        tcgetpgrp(STDIN_FILENO) == getpgrp() && tcgetpgrp(STDERR_FILENO) == getpgrp();
}

static BOOL authorizeDigest(NSData *sha) {
    if (!foregroundTerminal()) return NO;
    NSMutableString *hex = [NSMutableString string];
    for (NSUInteger i = 0; i < sha.length; i++) [hex appendFormat:@"%02x", ((const uint8_t *)sha.bytes)[i]];
    fprintf(stderr, "MailAster worker SHA-256: %s\n", hex.UTF8String);
    LAContext *ctx = [LAContext new];
    ctx.touchIDAuthenticationAllowableReuseDuration = 0;
    if (![ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:nil]) return NO;
    NSString *reason = [@"签署 MailAster 发布文件。请核对 SHA-256：\n" stringByAppendingString:hex];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block BOOL allowed = NO;
    [ctx evaluatePolicy:LAPolicyDeviceOwnerAuthentication localizedReason:reason reply:^(BOOL ok, NSError * __unused err) {
        allowed = ok;
        dispatch_semaphore_signal(done);
    }];
    while (dispatch_semaphore_wait(done, DISPATCH_TIME_NOW)) {
        [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    }
    [ctx invalidate];
    return allowed && foregroundTerminal();
}

static NSDictionary *keyQuery(SecKeychainRef kc) {
    return @{KEY(kSecClass):KEY(kSecClassKey), KEY(kSecAttrKeyClass):KEY(kSecAttrKeyClassPrivate),
        KEY(kSecAttrApplicationTag):[publisherTag dataUsingEncoding:NSUTF8StringEncoding],
        KEY(kSecMatchSearchList):@[KEY(kc)], KEY(kSecUseDataProtectionKeychain):@NO,
        KEY(kSecMatchLimit):KEY(kSecMatchLimitAll), KEY(kSecReturnRef):@YES};
}

static OSStatus lookupKey(SecKeychainRef kc, SecKeyRef *out) {
    CFTypeRef found = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)keyQuery(kc), &found);
    if (status != errSecSuccess) return status;
    NSArray *keys = CFBridgingRelease(found);
    if (![keys isKindOfClass:NSArray.class] || keys.count != 1 || CFGetTypeID((__bridge CFTypeRef)keys.firstObject) != SecKeyGetTypeID()) return errSecInvalidItemRef;
    if (out) *out = (SecKeyRef)CFRetain((__bridge CFTypeRef)keys.firstObject);
    return errSecSuccess;
}

static OSStatus createExclusive(SecKeychainRef kc, SecKeyRef *key) {
    OSStatus status = lookupKey(kc, NULL);
    if (status != errSecItemNotFound) return status == errSecSuccess ? errSecDuplicateItem : status;
    // A generated EC key's application label depends on its new public key. A
    // separate unique service/account pair claims enrollment across processes.
    const char *service = publisherTag.UTF8String;
    SecKeychainItemRef claim = NULL;
    status = SecKeychainAddGenericPassword(kc, (UInt32)strlen(service), service, 6, "enroll", 1, "1", &claim);
    if (status != errSecSuccess) return status;
    SecAccessRef access = NULL;
    SecTrustedApplicationRef self = NULL;
    status = SecTrustedApplicationCreateFromPath(NULL, &self);
    if (status == errSecSuccess) status = SecAccessCreate(CFSTR("MailAster local publisher"), (__bridge CFArrayRef)@[KEY(self)], &access);
    if (self) CFRelease(self);
    if (status == errSecSuccess) {
        NSDictionary *attrs = @{KEY(kSecUseKeychain):KEY(kc), KEY(kSecAttrKeyType):KEY(kSecAttrKeyTypeECSECPrimeRandom),
            KEY(kSecAttrKeySizeInBits):@256, KEY(kSecAttrAccess):KEY(access), KEY(kSecAttrIsExtractable):@NO,
            KEY(kSecPrivateKeyAttrs):@{KEY(kSecAttrApplicationTag):[publisherTag dataUsingEncoding:NSUTF8StringEncoding],
                KEY(kSecAttrLabel):publisherTag, KEY(kSecAttrIsPermanent):@YES, KEY(kSecAttrIsExtractable):@NO,
                KEY(kSecAttrCanSign):@YES, KEY(kSecAttrCanDecrypt):@NO, KEY(kSecAttrCanDerive):@NO}};
        SecKeyRef publicKey = NULL;
        status = SecKeyGeneratePair((__bridge CFDictionaryRef)attrs, &publicKey, key);
        if (publicKey) CFRelease(publicKey);
    }
    if (access) CFRelease(access);
    if (status != errSecSuccess && lookupKey(kc,NULL) == errSecItemNotFound) SecKeychainItemDelete(claim);
    CFRelease(claim);
    return status;
}

static NSData *publicPEM(SecKeyRef key) {
    SecKeyRef pub = SecKeyCopyPublicKey(key);
    if (!pub) return nil;
    NSData *point = CFBridgingRelease(SecKeyCopyExternalRepresentation(pub, NULL));
    CFRelease(pub);
    if (point.length != 65 || ((const uint8_t *)point.bytes)[0] != 4) return nil;
    // RFC 5480 SubjectPublicKeyInfo for id-ecPublicKey / prime256v1.
    const uint8_t prefix[] = {0x30,0x59,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,0x02,0x01,0x06,0x08,
        0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x03,0x42,0x00};
    NSMutableData *der = [NSMutableData dataWithBytes:prefix length:sizeof(prefix)];
    [der appendData:point];
    NSString *b64 = [der base64EncodedStringWithOptions:NSDataBase64Encoding64CharacterLineLength | NSDataBase64EncodingEndLineWithLineFeed];
    return [[NSString stringWithFormat:@"-----BEGIN PUBLIC KEY-----\n%@\n-----END PUBLIC KEY-----\n", b64] dataUsingEncoding:NSASCIIStringEncoding];
}

static BOOL writeAll(int fd, NSData *data) {
    size_t offset = 0;
    while (offset < data.length) {
        ssize_t n = write(fd, (const char *)data.bytes + offset, data.length - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return NO;
        offset += (size_t)n;
    }
    return fsync(fd) == 0;
}

static void finishOutput(int fd, const char *path, BOOL keep) {
    if (fd < 0) return;
    struct stat opened, named;
    if (!keep && fstat(fd,&opened) == 0 && lstat(path,&named) == 0 && opened.st_dev == named.st_dev && opened.st_ino == named.st_ino) unlink(path);
    close(fd);
}

static int runPublisher(int argc, const char *argv[], NSString *keychainPath) {
    if (argc != 5 || (strcmp(argv[1], "enroll") && strcmp(argv[1], "sign"))) {
        fprintf(stderr,"Usage: publisher enroll|sign <worker-file> <new-spki.pem> <new-signature.der>\n"); return 2;
    }
    BOOL enroll = !strcmp(argv[1], "enroll");
    if (!enroll && !foregroundTerminal()) { fprintf(stderr,"Run sign in your foreground terminal.\n"); return 1; }
    Boolean interactive = true;
    if (!keychainPath || SecKeychainSetUserInteractionAllowed(false) != errSecSuccess ||
        SecKeychainGetUserInteractionAllowed(&interactive) != errSecSuccess || interactive) return 1;
    NSData *worker = readWorker(argv[2]);
    if (!worker) { fprintf(stderr,"Cannot read this worker as a regular file.\n"); return 1; }
    NSData *sha = digest(worker);
    SecKeychainRef kc = NULL;
    SecKeyRef key = NULL;
    OSStatus status = SecKeychainOpen(keychainPath.fileSystemRepresentation, &kc);
    SecKeychainStatus state = 0;
    if (status != errSecSuccess || SecKeychainGetStatus(kc,&state) != errSecSuccess || !(state & kSecUnlockStateStatus)) {
        if (kc) CFRelease(kc); fprintf(stderr,"Publisher keychain unavailable or locked.\n"); return 1;
    }
    const int flags = O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC;
    int pubFd = open(argv[3],flags,0600), sigFd = pubFd >= 0 ? open(argv[4],flags,0600) : -1;
    BOOL success = NO;
    if (pubFd >= 0 && sigFd >= 0) {
        status = enroll ? createExclusive(kc,&key) : lookupKey(kc,&key);
        if (status == errSecSuccess && key) {
            const CSSM_KEY *cssmKey = NULL;
            OSStatus metadata = SecKeyGetCSSMKey(key,&cssmKey);
            BOOL protectedKey = metadata == errSecSuccess && cssmKey &&
                cssmKey->KeyHeader.KeyClass == CSSM_KEYCLASS_PRIVATE_KEY && cssmKey->KeyHeader.AlgorithmId == CSSM_ALGID_ECDSA &&
                cssmKey->KeyHeader.LogicalKeySizeInBits == 256 && (cssmKey->KeyHeader.KeyAttr & CSSM_KEYATTR_PERMANENT) &&
                !(cssmKey->KeyHeader.KeyAttr & CSSM_KEYATTR_EXTRACTABLE);
            NSData *pem = publicPEM(key);
            SecKeyAlgorithm algorithm = kSecKeyAlgorithmECDSASignatureDigestX962SHA256;
            if (!pem) status = errSecInvalidKeyRef;
            else if (!protectedKey) status = errSecParam;
            else if (!SecKeyIsAlgorithmSupported(key,kSecKeyOperationTypeSign,algorithm)) status = errSecCSUnsupportedAlgorithm;
            else if (enroll || authorizeDigest(sha)) {
                NSData *sig = CFBridgingRelease(SecKeyCreateSignature(key,algorithm,(__bridge CFDataRef)sha,NULL));
                success = sig.length && writeAll(pubFd,pem) && writeAll(sigFd,sig);
            }
        }
    }
    if (!success) fprintf(stderr,"Publisher operation did not complete (status %d). Existing keys require a confirmed sign.\n", (int)status);
    finishOutput(pubFd,argv[3],success); finishOutput(sigFd,argv[4],success);
    if (key) CFRelease(key);
    CFRelease(kc);
    return success ? 0 : 1;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        const struct passwd *owner = getpwuid(getuid());
        NSString *home = owner ? [NSString stringWithUTF8String:owner->pw_dir] : nil;
        return runPublisher(argc, argv, [home stringByAppendingPathComponent:@"Library/Keychains/login.keychain-db"]);
    }
}
