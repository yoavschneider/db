FROM nginx:1.27-alpine

COPY landing-page/nginx.conf /etc/nginx/conf.d/default.conf
COPY landing-page /usr/share/nginx/html
COPY data /usr/share/nginx/html/data
COPY dist /usr/share/nginx/html/dist
