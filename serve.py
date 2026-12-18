#!/usr/bin/env python3
"""iPhone · Web — static file server with COOP/COEP headers"""

import http.server
import os
import sys
import socketserver
import functools

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(DIR, 'web')

class COIHandler(http.server.SimpleHTTPRequestHandler):
    """Handler that adds COOP/COEP headers for cross-origin isolation."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB_DIR, **kwargs)

    def end_headers(self):
        # Enable cross-origin isolation for SharedArrayBuffer
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('Cross-Origin-Resource-Policy', 'cross-origin')
        # Cache control for static assets
        if self.path.endswith('.wasm') or self.path.endswith('.mjs') or self.path.endswith('.js'):
            self.send_header('Cache-Control', 'public, max-age=3600')
        super().end_headers()

    def translate_path(self, path):
        # Serve firmware files from the firmware/ directory
        # e.g. /firmware/iphone-iPhone12,1-26.0.1.tar.zst
        if path.startswith('/firmware/'):
            firmware_dir = os.path.join(DIR, 'firmware')
            return os.path.join(firmware_dir, path[len('/firmware/'):])
        return super().translate_path(path)

    def log_message(self, format, *args):
        # Cleaner logging
        sys.stderr.write('[%s] %s\n' % (self.log_date_time_string(), format % args))

class ThreadingServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

if __name__ == '__main__':
    handler = functools.partial(COIHandler)
    with ThreadingServer(('0.0.0.0', PORT), handler) as httpd:
        print(f'iPhone · Web — serving at http://localhost:{PORT}/')
        print(f'Web root: {WEB_DIR}')
        print('Press Ctrl+C to stop.')
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print('\nServer stopped.')
            httpd.shutdown()
