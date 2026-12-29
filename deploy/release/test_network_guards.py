"""Deterministic transport tests; no Docker socket, HTTP connection or real token."""
import base64
import hashlib
import io
import json
import ssl
import unittest
import urllib.error
from email.message import Message
from unittest.mock import patch, Mock

import poker_release as r

URL = r.GITHUB_API+"/branches/dev"


class Body(io.BytesIO):
    status = 200
    def __enter__(self):
        return self
    def __exit__(self, *_):
        self.close()


def http_error(status, retry=None):
    headers = Message()
    if retry is not None:
        headers["Retry-After"] = retry
    return urllib.error.HTTPError(URL,status,"fixture",headers,io.BytesIO())


class NetworkGuards(unittest.TestCase):
    def setUp(self):
        self.clock=100.0
        self.sleep=[]
        self.opener=Mock()
        def advance(delay):
            self.sleep.append(delay)
            self.clock += delay
        for obj,name,val in ((r.time,"monotonic",lambda: self.clock),
                             (r.time,"sleep",advance),
                             (r.urllib.request,"build_opener",lambda *_: self.opener)):
            p=patch.object(obj,name,val)
            p.start(); self.addCleanup(p.stop)

    def test_timeout_and_503_are_retried_but_success_keeps_exact_payload(self):
        self.opener.open.side_effect=[urllib.error.URLError(TimeoutError()),http_error(503),Body(b"source")]
        self.assertEqual(r.get_official(URL),b"source")
        self.assertEqual(self.opener.open.call_count,3)
        self.assertEqual(self.sleep,[1,2])
        for call in self.opener.open.call_args_list:
            self.assertEqual(call.args[0].full_url,URL)
            self.assertLessEqual(call.kwargs["timeout"],18)

    def test_transient_exhaustion_bounded(self):
        self.opener.open.side_effect=TimeoutError()
        with self.assertRaisesRegex(r.Refused,"bounded retries"):
            r.get_official(URL)
        self.assertEqual(self.opener.open.call_count,3)
        self.assertEqual(self.sleep,[1,2])

    def test_rate_limit_respects_retry_after_within_budget(self):
        self.opener.open.side_effect=[http_error(429,"4"),Body(b"ok")]
        self.assertEqual(r.get_official(URL),b"ok")
        self.assertEqual(self.sleep,[4])

    def test_rate_limit_beyond_budget_refuses_instead_of_polling(self):
        self.opener.open.side_effect=http_error(429,"70")
        with self.assertRaisesRegex(r.Refused,"retry-after exceeds"):
            r.get_official(URL)
        self.assertEqual(self.opener.open.call_count,1)
        self.assertFalse(self.sleep)

    def test_permanent_http_errors_and_tls_refused_without_retry(self):
        for error in (http_error(401),http_error(403),http_error(404),http_error(302),
                      urllib.error.URLError(ssl.SSLCertVerificationError("fixture"))):
            with self.subTest(error=type(error).__name__):
                self.opener.open.reset_mock(); self.opener.open.side_effect=error
                with self.assertRaises(r.Refused):
                    r.get_official(URL)
                self.assertEqual(self.opener.open.call_count,1)
        self.assertFalse(self.sleep)

    def test_invalid_origin_and_oversized_content_not_retried(self):
        for url in ("http://api.github.com/repos/Ishee11/poc/branches/dev",
                    "https://api.github.com.evil.invalid/repos/Ishee11/poc/branches/dev",
                    "https://raw.githubusercontent.com/Ishee11/poc/dev/web/index.html",
                    "https://api.github.com/repos/not-owner/poc/branches/dev"):
            with self.subTest(url=url),self.assertRaises(r.Refused):
                r.get_official(url)
        self.assertFalse(self.opener.open.called)
        self.opener.open.side_effect=[Body(b"x"*9),Body(b"ignored")]
        with self.assertRaisesRegex(r.Refused,"response invalid"):
            r.get_official(URL,maximum=8)
        self.assertEqual(self.opener.open.call_count,1)

    def test_shared_chain_deadline_bounds_wait_and_socket_timeout(self):
        self.opener.open.side_effect=TimeoutError()
        with self.assertRaises(r.Refused):
            r.get_official(URL,deadline=self.clock+0.9)
        self.assertEqual(self.opener.open.call_count,1)
        self.assertLessEqual(self.opener.open.call_args.kwargs["timeout"],0.91)
        self.assertFalse(self.sleep)

    def test_blob_retries_stay_on_exact_api_and_share_deadline(self):
        raw=b"fixture"
        oid=hashlib.sha1(b"blob 7\0"+raw).hexdigest()
        doc={"sha":oid,"size":len(raw),"encoding":"base64","content":base64.b64encode(raw).decode()}
        entry={"sha":oid,"size":len(raw),"type":"blob"}
        want=hashlib.sha256(raw).hexdigest()
        self.opener.open.side_effect=[TimeoutError(),Body(json.dumps(doc).encode())]
        r.verify_source_blob(entry,want,deadline=self.clock+3)
        self.assertEqual(self.opener.open.call_count,2)
        self.assertEqual(self.sleep,[1])
        for call in self.opener.open.call_args_list:
            req=call.args[0]
            self.assertEqual(req.full_url,r.GITHUB_API+"/git/blobs/"+oid)
            self.assertFalse(req.has_header("Authorization"))
            self.assertLessEqual(call.kwargs["timeout"],3)

    def test_blob_rejects_malformed_and_oversize_response_without_retry(self):
        raw=b"fixture"
        oid=hashlib.sha1(b"blob 7\0"+raw).hexdigest()
        entry={"sha":oid,"size":len(raw),"type":"blob"}
        want=hashlib.sha256(raw).hexdigest()
        for response,maximum in ((b'{"sha":',1024),(b"x"*9,8)):
            self.opener.open.reset_mock()
            self.opener.open.side_effect=[Body(response),Body(b"ignored")]
            with self.subTest(response=response),patch.object(r,"SOURCE_BLOB_RESPONSE_MAX",maximum),self.assertRaises(r.Refused):
                r.verify_source_blob(entry,want,deadline=self.clock+3)
            self.assertEqual(self.opener.open.call_count,1)
        self.assertFalse(self.sleep)
