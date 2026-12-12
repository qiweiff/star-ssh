package main

func handleSiteCerts(args []string) {
	if len(args) == 0 {
		fail(2, "usage: star-ssh-helper site-certs <nginx|website|cert|trust> ...")
	}

	switch args[0] {
	case "nginx":
		handleSiteCertsNginx(args[1:])
	case "cert":
		handleSiteCertsCert(args[1:])
	case "website":
		handleSiteCertsWebsite(args[1:])
	case "trust":
		handleSiteCertsTrust(args[1:])
	default:
		fail(2, "unknown site-certs command: "+args[0])
	}
}
