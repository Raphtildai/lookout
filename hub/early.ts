// Imported first, before anything uses Node's thread pool. On cPanel/CloudLinux every thread
// counts toward the account's process limit (often 50), and Node starts 4 pool threads by
// default. Lookout does little file or DNS work at once, so 2 are plenty.
process.env.UV_THREADPOOL_SIZE ??= "2";
