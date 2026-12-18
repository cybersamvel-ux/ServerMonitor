package main

import (
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"os"
	"strconv"
	"strings"
	"time"
)

// smtpTLS is a variable so tests can trust their own certificate.
var smtpTLS = func(host string) *tls.Config {
	return &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
}

// loginAuth is AUTH LOGIN, for servers that don't offer PLAIN (Outlook).
type loginAuth struct{ user, pass string }

func (a loginAuth) Start(*smtp.ServerInfo) (string, []byte, error) { return "LOGIN", nil, nil }

func (a loginAuth) Next(prompt []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	if strings.Contains(strings.ToLower(string(prompt)), "user") {
		return []byte(a.user), nil
	}
	return []byte(a.pass), nil
}

func localSMTP(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

// mailMessage builds a plain-text message; everything that came from outside is
// encoded, so a rule name can't add headers.
func mailMessage(from *mail.Address, to []string, m channelMsg, now time.Time) []byte {
	sender := *from
	if sender.Name == "" {
		sender.Name = "ServerMonitor"
	}
	title := strings.NewReplacer("\r", " ", "\n", " ").Replace(m.Title)
	text := base64.StdEncoding.EncodeToString([]byte(m.Title + "\n\n" + m.Body + "\n\n— ServerMonitor, " + m.Host + "\n"))
	var b strings.Builder
	for _, h := range [][2]string{
		{"From", sender.String()},
		{"To", strings.Join(to, ", ")},
		{"Subject", mime.BEncoding.Encode("utf-8", m.icon()+" "+title)},
		{"Date", now.Format(time.RFC1123Z)},
		{"Message-ID", "<" + randomID() + randomID() + "@servermonitor>"},
		{"Auto-Submitted", "auto-generated"},
		{"MIME-Version", "1.0"},
		{"Content-Type", "text/plain; charset=utf-8"},
		{"Content-Transfer-Encoding", "base64"},
	} {
		b.WriteString(h[0] + ": " + h[1] + "\r\n")
	}
	b.WriteString("\r\n")
	for len(text) > 76 {
		b.WriteString(text[:76] + "\r\n")
		text = text[76:]
	}
	b.WriteString(text + "\r\n")
	return []byte(b.String())
}

func sendMail(c channel, m channelMsg) error {
	from, err := mail.ParseAddress(c.From)
	if err != nil {
		return permanentErr{err}
	}
	to, err := emailList(c.To)
	if err != nil {
		return permanentErr{err}
	}
	err = smtpDeliver(c, from.Address, to, mailMessage(from, to, m, time.Now()))
	var te *textproto.Error
	if errors.As(err, &te) && te.Code >= 500 {
		return permanentErr{err}
	}
	return err
}

func smtpDeliver(c channel, from string, to []string, body []byte) error {
	conn, err := net.DialTimeout("tcp", net.JoinHostPort(c.Host, strconv.Itoa(c.Port)), 15*time.Second)
	if err != nil {
		return err
	}
	_ = conn.SetDeadline(time.Now().Add(45 * time.Second))
	if c.Security == "tls" {
		conn = tls.Client(conn, smtpTLS(c.Host))
	}
	cl, err := smtp.NewClient(conn, c.Host)
	if err != nil {
		conn.Close()
		return err
	}
	defer cl.Close()
	name, _ := os.Hostname()
	if !reSMTPHost.MatchString(name) {
		name = "localhost"
	}
	if err := cl.Hello(name); err != nil {
		return err
	}
	if c.Security == "starttls" {
		// Never fall back to plain text: the password would go out in the clear.
		if ok, _ := cl.Extension("STARTTLS"); !ok {
			return permanentErr{errors.New(T("сервер не поддерживает STARTTLS", "the server doesn't support STARTTLS"))}
		}
		if err := cl.StartTLS(smtpTLS(c.Host)); err != nil {
			return err
		}
	}
	if c.User != "" {
		if c.Security == "none" && !localSMTP(c.Host) {
			return permanentErr{errors.New(T("пароль нельзя отправлять без шифрования: выберите TLS или STARTTLS", "a password can't be sent unencrypted: choose TLS or STARTTLS"))}
		}
		ok, methods := cl.Extension("AUTH")
		if !ok {
			return permanentErr{errors.New(T("сервер не принимает вход с паролем на этом порту", "the server doesn't accept a login on this port"))}
		}
		auth := smtp.PlainAuth("", c.User, c.Pass, c.Host)
		up := " " + strings.ToUpper(methods) + " "
		if !strings.Contains(up, " PLAIN ") && strings.Contains(up, " LOGIN ") {
			auth = loginAuth{c.User, c.Pass}
		}
		if err := cl.Auth(auth); err != nil {
			return fmt.Errorf(T("вход на почту: %w", "mail login: %w"), err)
		}
	}
	if err := cl.Mail(from); err != nil {
		return err
	}
	for _, a := range to {
		if err := cl.Rcpt(a); err != nil {
			return fmt.Errorf("%s: %w", a, err)
		}
	}
	w, err := cl.Data()
	if err != nil {
		return err
	}
	if _, err := w.Write(body); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	_ = cl.Quit() // accepted already
	return nil
}
