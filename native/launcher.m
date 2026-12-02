// The only process trusted with the MailAster Keychain item starts its own
// worker. User-provided descriptors, JS paths and Node switches are never used.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <CommonCrypto/CommonDigest.h>
#import <mach-o/dyld.h>
#import <arpa/inet.h>
#import <sys/socket.h>
#import <sys/wait.h>
#import <sys/resource.h>
#import <sys/stat.h>
#import <spawn.h>
#import <signal.h>
#import <unistd.h>
#import <fcntl.h>
#import <errno.h>

extern NSDictionary *handlePrivateRequest(NSDictionary *);
static volatile sig_atomic_t workerPid = 0;

static void forwardSignal(int sig) {
    if (workerPid > 0) kill(workerPid, sig);
}

static BOOL transfer(int fd, void *data, size_t len, BOOL writing) {
    char *ptr = data;
    while (len) {
        ssize_t n = writing ? write(fd, ptr, len) : read(fd, ptr, len);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return NO;
        ptr += n;
        len -= n;
    }
    return YES;
}

static NSString *nodePath(void) {
    NSString *custom = NSProcessInfo.processInfo.environment[@"MAILASTER_NODE"];
    if (custom) return custom.isAbsolutePath ? custom : nil;
    for (NSString *dir in [NSProcessInfo.processInfo.environment[@"PATH"] componentsSeparatedByString:@":"]) {
        NSString *candidate = [dir stringByAppendingPathComponent:@"node"];
        if (dir.isAbsolutePath && access(candidate.fileSystemRepresentation, X_OK) == 0) return candidate;
    }
    return nil;
}

#if defined(MAILASTER_PUBLISHER_POINT) && defined(WORKER_SHA256)
#error Select exactly one worker verification mode
#endif

#ifdef MAILASTER_PUBLISHER_POINT
static NSData *readReleaseFile(NSString *path, size_t limit) {
    int fd = open(path.fileSystemRepresentation, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return nil;
    struct stat info;
    NSMutableData *data = nil;
    if (fstat(fd, &info) == 0 && S_ISREG(info.st_mode) && info.st_size > 0 && (uint64_t)info.st_size <= limit) {
        data = [NSMutableData dataWithLength:(NSUInteger)info.st_size];
        if (!transfer(fd, data.mutableBytes, data.length, NO)) data = nil;
        char extra;
        ssize_t count;
        do { count = read(fd, &extra, 1); } while (count < 0 && errno == EINTR);
        if (count != 0) data = nil;
    }
    close(fd);
    return data;
}

static BOOL verifyPublisher(NSData *worker, NSData *signature) {
    // Packaging checks this marker and its point when reusing a pinned host.
    static const struct { char tag[sizeof("MailAster P256 publisher v1")]; uint8_t point[65]; } publisher = {
        "MailAster P256 publisher v1", { MAILASTER_PUBLISHER_POINT }
    };
    _Static_assert(sizeof((uint8_t[]){ MAILASTER_PUBLISHER_POINT }) == 65, "Expected an uncompressed P-256 public point");
    NSData *publicKey = [NSData dataWithBytes:publisher.point length:sizeof(publisher.point)];
    NSDictionary *attributes = @{(__bridge id)kSecAttrKeyType:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
                                 (__bridge id)kSecAttrKeyClass:(__bridge id)kSecAttrKeyClassPublic,
                                 (__bridge id)kSecAttrKeySizeInBits:@256};
    SecKeyRef key = SecKeyCreateWithData((__bridge CFDataRef)publicKey, (__bridge CFDictionaryRef)attributes, NULL);
    if (!key) return NO;
    BOOL valid = SecKeyVerifySignature(key, kSecKeyAlgorithmECDSASignatureMessageX962SHA256,
        (__bridge CFDataRef)worker, (__bridge CFDataRef)signature, NULL);
    CFRelease(key);
    return valid;
}
#else
static NSString *hex(const unsigned char *bytes, size_t count) {
    NSMutableString *value = [NSMutableString stringWithCapacity:count * 2];
    for (size_t i = 0; i < count; ++i) [value appendFormat:@"%02x", bytes[i]];
    return value;
}
#endif

static NSData *workerBundle(void) {
    char executable[PATH_MAX];
    uint32_t length = sizeof(executable);
    if (_NSGetExecutablePath(executable, &length) != 0) return nil;
    NSString *real = [[NSString stringWithUTF8String:executable] stringByResolvingSymlinksInPath];
    NSString *path = [real.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"mailaster-worker.cjs"];
#ifdef MAILASTER_PUBLISHER_POINT
    NSData *worker = readReleaseFile(path, 128 * 1024 * 1024);
    NSData *signature = readReleaseFile([real.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"mailaster-worker.sig"], 72);
    return worker && signature && verifyPublisher(worker, signature) ? worker : nil;
#else
    // A private heap copy keeps the exact verified bytes across replacement or
    // in-place edits to an installation while it is being started.
    NSData *candidate = [NSData dataWithContentsOfFile:path options:NSDataReadingUncached error:NULL];
    if (!candidate || candidate.length > 128 * 1024 * 1024) return nil;
    NSData *bytes = [NSData dataWithBytes:candidate.bytes length:candidate.length];
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(bytes.bytes, (CC_LONG)bytes.length, digest);
    return [hex(digest, sizeof(digest)) isEqual:@WORKER_SHA256] ? bytes : nil;
#endif
}

static BOOL approvedRuntime(pid_t pid) {
    // Check the mapped, suspended child, closing the pathname-check/exec race.
    SecCodeRef code = NULL;
    SecRequirementRef requirement = NULL;
    NSString *rule = @"identifier \"node\" and anchor apple generic and certificate leaf[subject.OU] = \"HX7739G8FX\" and cdhash H\"" @NODE_CDHASH @"\"";
    OSStatus result = SecRequirementCreateWithString((__bridge CFStringRef)rule, kSecCSDefaultFlags, &requirement);
    NSDictionary *guest = @{(__bridge id)kSecGuestAttributePid:@(pid)};
    if (result == errSecSuccess) result = SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)guest, kSecCSDefaultFlags, &code);
    if (result == errSecSuccess) result = SecCodeCheckValidity(code, kSecCSDefaultFlags, requirement);
    if (code) CFRelease(code);
    if (requirement) CFRelease(requirement);
    return result == errSecSuccess;
}

static int launch(NSString *node, NSData *bundle, int argc, char **argv) {
    for (int f = 0; f <= 2; ++f) if (fcntl(f, F_GETFD) < 0) return 125;
    int ipc[2], source[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, ipc) || pipe(source)) return 125;
    // Never promote inherited fd 3/4 to an endpoint. Source descriptors must
    // also be outside [0,4], so dup2 actions cannot alias one another.
    int childIpc = fcntl(ipc[1], F_DUPFD_CLOEXEC, 5);
    int childSource = fcntl(source[0], F_DUPFD_CLOEXEC, 5);
    if (childIpc < 0 || childSource < 0) return 125;
    posix_spawn_file_actions_t acts;
    posix_spawnattr_t attr;
    if (posix_spawn_file_actions_init(&acts) || posix_spawnattr_init(&attr)) return 125;
    for (int f = 0; f <= 2; ++f) {
        if (posix_spawn_file_actions_addinherit_np(&acts, f)) return 125;
    }
    if (posix_spawn_file_actions_adddup2(&acts, childIpc, 3) ||
        posix_spawn_file_actions_adddup2(&acts, childSource, 4) ||
        posix_spawnattr_setflags(&attr, POSIX_SPAWN_START_SUSPENDED | POSIX_SPAWN_CLOEXEC_DEFAULT)) return 125;

    // esbuild bundles every non-builtin import. No loader searches cwd or a
    // node_modules tree. The production worker can only load sealed JS and
    // Node's own builtins, and cannot start the inspector by signal.
    const char *bootstrap =
        "const fs=require('node:fs'),M=require('node:module');"
        "const builtin=id=>{if(!M.isBuiltin(id))throw Error('External module unavailable');return require(id)};"
        "const src=fs.readFileSync(4,'utf8');fs.closeSync(4);"
        "new Function('require','module','exports','__filename','__dirname',src)(builtin,{exports:{}},{},'/mailaster/worker.cjs','/mailaster');";
    char **args = calloc((size_t)argc + 8, sizeof(char *));
    args[0] = (char *)node.fileSystemRepresentation;
    args[1] = "--disable-sigusr1"; args[2] = "--no-addons"; args[3] = "-e";
    args[4] = (char *)bootstrap; args[5] = "--"; args[6] = "mailaster";
    for (int i = 1; i < argc; ++i) args[6 + i] = argv[i];

    NSMutableArray<NSString *> *entries = [NSMutableArray arrayWithObjects:@"PATH=/usr/bin:/bin",
        [@"HOME=" stringByAppendingString:NSHomeDirectory()], nil];
    for (NSString *key in @[@"MAILASTER_CONFIG_DIR", @"MAILASTER_LOG_DIR", @"MAILASTER_DOWNLOAD_DIR",
                             @"MAILASTER_TOOLS", @"MAILASTER_PROFILE"]) {
        NSString *value = NSProcessInfo.processInfo.environment[key];
        if (value) [entries addObject:[NSString stringWithFormat:@"%@=%@", key, value]];
    }
    char **env = calloc(entries.count + 1, sizeof(char *));
    for (NSUInteger i = 0; i < entries.count; ++i) env[i] = strdup(entries[i].UTF8String);
    pid_t pid = -1;
    int err = posix_spawn(&pid, node.fileSystemRepresentation, &acts, &attr, args, env);
    posix_spawn_file_actions_destroy(&acts); posix_spawnattr_destroy(&attr);
    free(args);
    for (NSUInteger i = 0; i < entries.count; ++i) free(env[i]);
    free(env);
    close(childIpc); close(childSource); close(ipc[1]); close(source[0]);
    if (err) return 125;
    workerPid = pid;
    if (!approvedRuntime(pid)) {
        kill(pid, SIGKILL); waitpid(pid, NULL, 0);
        fputs("MailAster could not verify the pinned Node runtime. Use the official Node version used to build this package.\n", stderr);
        return 125;
    }
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, forwardSignal); signal(SIGINT, forwardSignal); signal(SIGHUP, forwardSignal);
    kill(pid, SIGCONT);
    BOOL ready = transfer(source[1], (void *)bundle.bytes, bundle.length, YES);
    close(source[1]);
    while (ready) {
        @autoreleasepool {
            uint32_t len = 0;
            if (!transfer(ipc[0], &len, sizeof(len), NO)) break;
            len = ntohl(len);
            if (!len || len > 96 * 1024 * 1024) break;
            NSMutableData *payload = [NSMutableData dataWithLength:len];
            if (!transfer(ipc[0], payload.mutableBytes, len, NO)) break;
            id request = [NSJSONSerialization JSONObjectWithData:payload options:0 error:NULL];
            if (![request isKindOfClass:NSDictionary.class]) break;
            NSDictionary *response = handlePrivateRequest(request);
            NSData *json = [NSJSONSerialization dataWithJSONObject:response options:0 error:NULL];
            if (!json || json.length > 128 * 1024) break;
            uint32_t n = htonl((uint32_t)json.length);
            ready = transfer(ipc[0], &n, sizeof(n), YES) && transfer(ipc[0], (void *)json.bytes, json.length, YES);
        }
    }
    close(ipc[0]);
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) if (errno != EINTR) return 125;
    workerPid = 0;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

int main(int argc, char **argv) {
    @autoreleasepool {
        struct rlimit core = {0, 0};
        if (setrlimit(RLIMIT_CORE, &core)) return 125;
        NSData *bytes = workerBundle();
        NSString *node = nodePath();
        if (!bytes || !node) {
            fputs("MailAster worker integrity or Node location check failed. Reinstall the package and check MAILASTER_NODE.\n", stderr);
            return 125;
        }
        return launch(node, bytes, argc, argv);
    }
}
